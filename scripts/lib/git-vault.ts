import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import * as readline from "node:readline";
import sharp from "sharp";
import {
  AppearanceRecord,
  AssetRecord,
  CanonicalQuestionRecord,
  CrawlCursorEntry,
  PassageRecord,
  RawHarvestedQuestion,
  RunHistoryEntry,
} from "./types.js";
import { buildFingerprint, findMatchingClone, QuestionFingerprint, SimHashBandIndex } from "./dedupe.js";
import { fetchBinaryBuffer, isUnproxiedAzureRunner } from "./http.js";

const MAX_JSONL_SHARD_BYTES = 45 * 1024 * 1024;
const MAX_SQL_BATCH_BYTES = 5 * 1024 * 1024;

async function ensureDir(dir: string) {
  await fs.mkdir(dir, { recursive: true });
}

export async function appendShardedJsonlBatch(
  subDir: string,
  prefix: string,
  records: unknown[]
): Promise<string> {
  const dir = path.resolve("vault", subDir);
  await ensureDir(dir);
  if (records.length === 0) return path.join(dir, `${prefix}-001.jsonl`);

  const existing = (await fs.readdir(dir))
    .filter((f) => f.startsWith(`${prefix}-`) && f.endsWith(".jsonl"))
    .sort();

  let shardIdx = existing.length > 0 ? existing.length : 1;
  let targetFile =
    existing.length > 0
      ? path.join(dir, existing[existing.length - 1])
      : path.join(dir, `${prefix}-001.jsonl`);
  let currentSize = fsSync.existsSync(targetFile) ? (await fs.stat(targetFile)).size : 0;

  let chunkLines: string[] = [];
  let chunkBytes = 0;

  const flushChunk = async () => {
    if (chunkLines.length === 0) return;
    await fs.appendFile(targetFile, chunkLines.join("\n") + "\n", "utf8");
    currentSize += chunkBytes;
    chunkLines = [];
    chunkBytes = 0;
  };

  for (const rec of records) {
    const line = JSON.stringify(rec);
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (currentSize + chunkBytes > 0 && currentSize + chunkBytes + lineBytes >= MAX_JSONL_SHARD_BYTES) {
      await flushChunk();
      shardIdx++;
      targetFile = path.join(dir, `${prefix}-${String(shardIdx).padStart(3, "0")}.jsonl`);
      currentSize = 0;
    }
    chunkLines.push(line);
    chunkBytes += lineBytes;
  }
  await flushChunk();
  return targetFile;
}

export async function appendShardedJsonl(subDir: string, prefix: string, record: unknown): Promise<string> {
  return appendShardedJsonlBatch(subDir, prefix, [record]);
}

/**
 * Stream one JSONL file line by line so large vault shards never have to be
 * materialized as a single string + array in memory.
 */
export async function forEachJsonlFile<T>(
  filePath: string,
  onRecord: (rec: T) => void | Promise<void>
): Promise<number> {
  if (!fsSync.existsSync(filePath)) return 0;
  const input = fsSync.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let count = 0;
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      await onRecord(JSON.parse(trimmed) as T);
      count++;
    }
  } finally {
    rl.close();
    input.destroy();
  }
  return count;
}

export async function forEachJsonlInDir<T>(
  subDir: string,
  prefixFilter: string | undefined,
  onRecord: (rec: T) => void | Promise<void>
): Promise<number> {
  const dir = path.resolve("vault", subDir);
  if (!fsSync.existsSync(dir)) return 0;
  const files = (await fs.readdir(dir))
    .filter((f) => f.endsWith(".jsonl") && (!prefixFilter || f.startsWith(`${prefixFilter}-`)))
    .sort();

  let total = 0;
  for (const file of files) {
    total += await forEachJsonlFile<T>(path.join(dir, file), onRecord);
  }
  return total;
}

export async function readAllJsonlInDir<T>(subDir: string, prefixFilter?: string): Promise<T[]> {
  const out: T[] = [];
  await forEachJsonlInDir<T>(subDir, prefixFilter, (rec) => {
    out.push(rec);
  });
  return out;
}

function sqlLit(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "number") return Number.isFinite(val) ? String(val) : "NULL";
  return `'${String(val).replace(/'/g, "''")}'`;
}

export async function appendSqlStatements(statements: string[]): Promise<void> {
  if (statements.length === 0) return;
  const dir = path.resolve("vault/sql-batches");
  await ensureDir(dir);

  const existing = (await fs.readdir(dir))
    .filter((f) => f.startsWith("batch-") && f.endsWith(".sql"))
    .sort();

  let batchIdx = existing.length > 0 ? existing.length : 1;
  let target =
    existing.length > 0 ? path.join(dir, existing[existing.length - 1]) : path.join(dir, "batch-0001.sql");
  let currentSize = fsSync.existsSync(target) ? (await fs.stat(target)).size : 0;

  let chunk: string[] = [];
  let chunkBytes = 0;

  const flushChunk = async () => {
    if (chunk.length === 0) return;
    await fs.appendFile(target, chunk.join("\n") + "\n", "utf8");
    currentSize += chunkBytes;
    chunk = [];
    chunkBytes = 0;
  };

  for (const stmt of statements) {
    const stmtBytes = Buffer.byteLength(stmt, "utf8") + 1;
    if (currentSize + chunkBytes > 0 && currentSize + chunkBytes + stmtBytes >= MAX_SQL_BATCH_BYTES) {
      await flushChunk();
      batchIdx++;
      target = path.join(dir, `batch-${String(batchIdx).padStart(4, "0")}.sql`);
      currentSize = 0;
    }
    chunk.push(stmt);
    chunkBytes += stmtBytes;
  }
  await flushChunk();
}

export async function downloadDiagramToRepoWebp(
  imageUrl: string,
  subjectCode: string,
  canonicalId: string,
  idx: number
): Promise<AssetRecord | null> {
  try {
    const rawBuf = await fetchBinaryBuffer(imageUrl, 15_000);
    if (!rawBuf) return null;

    const assetDir = path.resolve("vault/assets", subjectCode);
    await ensureDir(assetDir);
    const fileName = `${canonicalId}-${idx}.webp`;
    const fullPath = path.join(assetDir, fileName);

    const info = await sharp(rawBuf).webp({ quality: 82, effort: 4 }).toFile(fullPath);
    if ((info.width ?? 0) < 16 || (info.height ?? 0) < 16) {
      await fs.unlink(fullPath).catch(() => {});
      return null;
    }

    return {
      id: `ast_${crypto.randomUUID().slice(0, 12)}`,
      canonicalQuestionId: canonicalId,
      placement: "stem",
      repoPath: `vault/assets/${subjectCode}/${fileName}`,
      sourceUrl: imageUrl,
      width: info.width,
      height: info.height,
      altText: `${subjectCode} exam diagram`,
    };
  } catch {
    return null;
  }
}

export async function downloadUniqueDiagrams(
  candidateUrls: string[],
  subjectCode: string,
  canonicalId: string,
  maxAssets = 4
): Promise<AssetRecord[]> {
  const assets: AssetRecord[] = [];
  const uniqueUrls = Array.from(new Set(candidateUrls));
  const resolvedBasenames = new Set<string>();

  for (const url of uniqueUrls) {
    if (assets.length >= maxAssets) break;
    let baseKey = url;
    try {
      const pathname = new URL(url).pathname;
      const base = pathname.split("/").pop() ?? "";
      if (base && /\.(?:png|jpe?g|webp|gif|svg|bmp)$/i.test(base)) {
        baseKey = base.toLowerCase();
      }
    } catch {
      // keep full url as key
    }
    if (resolvedBasenames.has(baseKey)) continue;

    const ast = await downloadDiagramToRepoWebp(url, subjectCode, canonicalId, assets.length);
    if (ast) {
      assets.push(ast);
      resolvedBasenames.add(baseKey);
    }
  }
  return assets;
}

export async function saveDiagramBuffersToRepoWebp(
  buffers: Array<{ bytes: Uint8Array; sourceUrl: string }>,
  subjectCode: string,
  canonicalId: string,
  maxAssets = 4
): Promise<AssetRecord[]> {
  const assets: AssetRecord[] = [];
  const assetDir = path.resolve("vault/assets", subjectCode);
  await ensureDir(assetDir);

  for (const item of buffers) {
    if (assets.length >= maxAssets) break;
    if (!item?.bytes || item.bytes.length < 150) continue;
    try {
      const fileName = `${canonicalId}-${assets.length}.webp`;
      const fullPath = path.join(assetDir, fileName);
      const info = await sharp(Buffer.from(item.bytes))
        .resize({ width: 1024, height: 1024, fit: "inside", withoutEnlargement: true })
        .webp({ quality: 76, effort: 4 })
        .toFile(fullPath);
      if ((info.width ?? 0) < 16 || (info.height ?? 0) < 16) {
        await fs.unlink(fullPath).catch(() => {});
        continue;
      }
      assets.push({
        id: `ast_${crypto.randomUUID().slice(0, 12)}`,
        canonicalQuestionId: canonicalId,
        placement: "stem",
        repoPath: `vault/assets/${subjectCode}/${fileName}`,
        sourceUrl: item.sourceUrl,
        width: info.width,
        height: info.height,
        altText: `${subjectCode} exam diagram`,
      });
    } catch {
      // ignore corrupted/non-raster buffer
    }
  }
  return assets;
}

export async function patchCanonicalAssetsInShards(
  subjectCode: string,
  patchMap: Map<string, AssetRecord[]>
): Promise<number> {
  if (patchMap.size === 0) return 0;
  const dir = path.resolve("vault/questions");
  if (!fsSync.existsSync(dir)) return 0;
  const prefix = `${subjectCode}-`;
  const files = (await fs.readdir(dir))
    .filter((f) => f.startsWith(prefix) && f.endsWith(".jsonl"))
    .sort();

  let patchedCount = 0;
  for (const file of files) {
    const fullPath = path.join(dir, file);
    const raw = await fs.readFile(fullPath, "utf8");
    const lines = raw.split("\n");
    let modified = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      // Fast pre-check before JSON.parse on 250K lines
      let matchedId: string | null = null;
      for (const cid of patchMap.keys()) {
        if (line.includes(`"${cid}"`)) {
          matchedId = cid;
          break;
        }
      }
      if (!matchedId) continue;
      const rec = JSON.parse(line) as CanonicalQuestionRecord;
      const newAssets = patchMap.get(rec.id);
      if (newAssets && newAssets.length > 0 && (rec.assets?.length ?? 0) === 0) {
        rec.assets = newAssets;
        lines[i] = JSON.stringify(rec);
        modified = true;
        patchedCount++;
      }
    }

    if (modified) {
      await fs.writeFile(fullPath, lines.join("\n"), "utf8");
    }
  }
  return patchedCount;
}

export function buildAssetInsertSql(a: AssetRecord): string {
  return `INSERT OR IGNORE INTO question_assets (id, canonical_question_id, placement, repo_path, width, height, alt_text) VALUES (${sqlLit(a.id)}, ${sqlLit(a.canonicalQuestionId)}, ${sqlLit(a.placement)}, ${sqlLit(a.repoPath)}, ${sqlLit(a.width)}, ${sqlLit(a.height)}, ${sqlLit(a.altText)});`;
}

export class VaultIngestor {
  private fingerprintsBySubj = new Map<string, QuestionFingerprint[]>();
  private exactMapBySubj = new Map<string, Map<string, QuestionFingerprint>>();
  private bandIndexBySubj = new Map<string, SimHashBandIndex>();
  private knownSourceIds = new Set<string>();
  private knownPassageHashes = new Set<string>();
  private canonicalHasAssets = new Set<string>();
  private initializedSubjects = new Set<string>();

  async initSubject(subjectCode: string) {
    if (this.initializedSubjects.has(subjectCode)) return;
    this.initializedSubjects.add(subjectCode);

    const fps: QuestionFingerprint[] = [];
    const exactMap = new Map<string, QuestionFingerprint>();
    const bandIndex = new SimHashBandIndex();
    await forEachJsonlInDir<QuestionFingerprint>("fingerprints", subjectCode, (fp) => {
      fps.push(fp);
      exactMap.set(fp.exactHash, fp);
      bandIndex.add(fp);
    });
    this.fingerprintsBySubj.set(subjectCode, fps);
    this.exactMapBySubj.set(subjectCode, exactMap);
    this.bandIndexBySubj.set(subjectCode, bandIndex);

    await forEachJsonlInDir<CanonicalQuestionRecord>("questions", subjectCode, (q) => {
      if (Array.isArray(q.assets) && q.assets.length > 0) {
        this.canonicalHasAssets.add(q.id);
      }
    });

    await forEachJsonlInDir<AppearanceRecord>("appearances", subjectCode, (a) => {
      if (a.sourceId) this.knownSourceIds.add(a.sourceId);
    });

    await forEachJsonlInDir<PassageRecord>("passages", subjectCode, (p) => {
      this.knownPassageHashes.add(p.contentHash);
    });
  }

  async ingestBatch(items: RawHarvestedQuestion[]): Promise<{
    newCanonical: number;
    clonesLinked: number;
    keyConflicts: number;
    skippedExistingSource: number;
    diagramsBackfilled: number;
  }> {
    let newCanonical = 0;
    let clonesLinked = 0;
    let keyConflicts = 0;
    let skippedExistingSource = 0;
    let diagramsBackfilled = 0;

    const pendingPassagesBySubj = new Map<string, PassageRecord[]>();
    const pendingQuestionsBySubj = new Map<string, CanonicalQuestionRecord[]>();
    const pendingQuestionsById = new Map<string, CanonicalQuestionRecord>();
    const pendingAssetPatchesBySubj = new Map<string, Map<string, AssetRecord[]>>();
    const pendingFpsBySubj = new Map<string, QuestionFingerprint[]>();
    const pendingAppsBySubj = new Map<string, AppearanceRecord[]>();
    const pendingSqlStmts: string[] = [];

    const pushMap = <T>(map: Map<string, T[]>, key: string, rec: T) => {
      const arr = map.get(key);
      if (arr) arr.push(rec);
      else map.set(key, [rec]);
    };

    for (const raw of items) {
      if (!raw.stemMd || raw.stemMd.trim().length < 4) continue;
      await this.initSubject(raw.subjectCode);

      if (this.knownSourceIds.has(raw.sourceId)) {
        skippedExistingSource++;
        continue;
      }
      this.knownSourceIds.add(raw.sourceId);

      let passageId: string | null = null;

      if (raw.passageText && raw.passageText.trim().length > 30) {
        const hash = crypto.createHash("sha256").update(raw.passageText.trim()).digest("hex").slice(0, 24);
        passageId = `pas_${hash}`;
        if (!this.knownPassageHashes.has(hash)) {
          this.knownPassageHashes.add(hash);
          const pasRec: PassageRecord = {
            id: passageId,
            subjectCode: raw.subjectCode,
            passageType: "comprehension",
            title: null,
            bodyMd: raw.passageText.trim(),
            contentHash: hash,
            createdAt: new Date().toISOString(),
          };
          pushMap(pendingPassagesBySubj, raw.subjectCode, pasRec);
          pendingSqlStmts.push(
            `INSERT OR IGNORE INTO passages (id, subject_code, passage_type, title, body_md, content_hash, created_at) VALUES (${sqlLit(pasRec.id)}, ${sqlLit(pasRec.subjectCode)}, ${sqlLit(pasRec.passageType)}, NULL, ${sqlLit(pasRec.bodyMd)}, ${sqlLit(pasRec.contentHash)}, ${sqlLit(pasRec.createdAt)});`
          );
        }
      }

      const fps = this.fingerprintsBySubj.get(raw.subjectCode)!;
      const exactMap = this.exactMapBySubj.get(raw.subjectCode)!;
      const bandIndex = this.bandIndexBySubj.get(raw.subjectCode)!;
      const cleanAnswer = (raw.answerKey ?? "").trim().toUpperCase();

      const tempFp = buildFingerprint("tmp", raw.stemMd, raw.options, cleanAnswer);
      const matched = findMatchingClone(tempFp, fps, exactMap, bandIndex);

      let canonicalId: string;

      if (matched) {
        canonicalId = matched.canonicalId;
        clonesLinked++;
        if (cleanAnswer && matched.answerKey && cleanAnswer !== matched.answerKey) {
          keyConflicts++;
        }

        // Backfill missing diagram onto an existing diagram-less canonical question
        if (
          ((raw.imageUrls?.length ?? 0) > 0 || (raw.imageBuffers?.length ?? 0) > 0) &&
          !this.canonicalHasAssets.has(canonicalId)
        ) {
          const backfilled =
            (raw.imageBuffers?.length ?? 0) > 0
              ? await saveDiagramBuffersToRepoWebp(raw.imageBuffers ?? [], raw.subjectCode, canonicalId, 4)
              : await downloadUniqueDiagrams(raw.imageUrls ?? [], raw.subjectCode, canonicalId, 4);
          if (backfilled.length > 0) {
            this.canonicalHasAssets.add(canonicalId);
            diagramsBackfilled += backfilled.length;
            const inFlightRec = pendingQuestionsById.get(canonicalId);
            if (inFlightRec) {
              inFlightRec.assets = backfilled;
            } else {
              let subjPatch = pendingAssetPatchesBySubj.get(raw.subjectCode);
              if (!subjPatch) {
                subjPatch = new Map();
                pendingAssetPatchesBySubj.set(raw.subjectCode, subjPatch);
              }
              subjPatch.set(canonicalId, backfilled);
            }
            for (const a of backfilled) {
              pendingSqlStmts.push(buildAssetInsertSql(a));
            }
          }
        }
      } else {
        canonicalId = `q_${raw.subjectCode.toLowerCase()}_${crypto.randomUUID().slice(0, 12)}`;
        newCanonical++;

        const assets =
          (raw.imageBuffers?.length ?? 0) > 0
            ? await saveDiagramBuffersToRepoWebp(raw.imageBuffers ?? [], raw.subjectCode, canonicalId, 4)
            : (raw.imageUrls?.length ?? 0) > 0
              ? await downloadUniqueDiagrams(raw.imageUrls ?? [], raw.subjectCode, canonicalId, 4)
              : [];
        if (assets.length > 0) {
          this.canonicalHasAssets.add(canonicalId);
        }

        const keyStatus: CanonicalQuestionRecord["keyStatus"] = cleanAnswer ? "verified" : "unverified";
        const qRec: CanonicalQuestionRecord = {
          id: canonicalId,
          subjectCode: raw.subjectCode,
          paperType: raw.paperType,
          passageId,
          sectionInstruction: raw.sectionInstruction ?? null,
          stemMd: raw.stemMd,
          options: raw.options,
          verifiedAnswer: cleanAnswer,
          explanationMd: raw.explanationMd ?? "",
          syllabusTopicSlug: raw.topicSlug ?? `${raw.subjectCode.toLowerCase()}/general`,
          difficulty: 2,
          keyStatus,
          sourceKind: "historical",
          assets,
          createdAt: new Date().toISOString(),
        };

        pushMap(pendingQuestionsBySubj, raw.subjectCode, qRec);
        pendingQuestionsById.set(canonicalId, qRec);

        const savedFp: QuestionFingerprint = { ...tempFp, canonicalId };
        fps.push(savedFp);
        exactMap.set(savedFp.exactHash, savedFp);
        bandIndex.add(savedFp);
        pushMap(pendingFpsBySubj, raw.subjectCode, savedFp);

        pendingSqlStmts.push(
          `INSERT OR IGNORE INTO canonical_questions (id, subject_code, paper_type, passage_id, section_instruction, stem_md, options_json, verified_answer, explanation_md, syllabus_topic_slug, difficulty, key_status, source_kind, created_at) VALUES (${sqlLit(qRec.id)}, ${sqlLit(qRec.subjectCode)}, ${sqlLit(qRec.paperType)}, ${sqlLit(qRec.passageId)}, ${sqlLit(qRec.sectionInstruction)}, ${sqlLit(qRec.stemMd)}, ${sqlLit(JSON.stringify(qRec.options))}, ${sqlLit(qRec.verifiedAnswer)}, ${sqlLit(qRec.explanationMd)}, ${sqlLit(qRec.syllabusTopicSlug)}, 2, ${sqlLit(qRec.keyStatus)}, 'historical', ${sqlLit(qRec.createdAt)});`
        );
        for (const a of assets) {
          pendingSqlStmts.push(buildAssetInsertSql(a));
        }
      }

      const appRec: AppearanceRecord = {
        id: `app_${crypto.randomUUID().slice(0, 12)}`,
        canonicalQuestionId: canonicalId,
        subjectCode: raw.subjectCode,
        examBody: raw.examBody,
        examVariant: raw.examVariant ?? "MAIN",
        institutionCode: raw.institutionCode ?? "",
        facultyCode: raw.facultyCode ?? "",
        examYear: raw.examYear || 0,
        questionNumber: raw.questionNumber || 0,
        printedAnswer: cleanAnswer || null,
        sourceId: raw.sourceId,
      };

      pushMap(pendingAppsBySubj, raw.subjectCode, appRec);
      pendingSqlStmts.push(
        `INSERT OR IGNORE INTO question_appearances (id, canonical_question_id, exam_body, exam_variant, institution_code, faculty_code, exam_year, question_number, printed_answer) VALUES (${sqlLit(appRec.id)}, ${sqlLit(appRec.canonicalQuestionId)}, ${sqlLit(appRec.examBody)}, ${sqlLit(appRec.examVariant)}, ${sqlLit(appRec.institutionCode)}, ${sqlLit(appRec.facultyCode)}, ${sqlLit(appRec.examYear)}, ${sqlLit(appRec.questionNumber)}, ${sqlLit(appRec.printedAnswer)});`
      );
    }

    // Flush all buffered records in batched append writes (16x fewer filesystem syscalls)
    for (const [subj, recs] of pendingPassagesBySubj) {
      await appendShardedJsonlBatch("passages", subj, recs);
    }
    for (const [subj, recs] of pendingQuestionsBySubj) {
      await appendShardedJsonlBatch("questions", subj, recs);
    }
    for (const [subj, patchMap] of pendingAssetPatchesBySubj) {
      await patchCanonicalAssetsInShards(subj, patchMap);
    }
    for (const [subj, recs] of pendingFpsBySubj) {
      await appendShardedJsonlBatch("fingerprints", subj, recs);
    }
    for (const [subj, recs] of pendingAppsBySubj) {
      await appendShardedJsonlBatch("appearances", subj, recs);
    }
    await appendSqlStatements(pendingSqlStmts);

    return { newCanonical, clonesLinked, keyConflicts, skippedExistingSource, diagramsBackfilled };
  }
}

const CURSORS_PATH = path.resolve("vault/ledger/cursors.json");
const RUNS_PATH = path.resolve("vault/ledger/runs.json");

export async function loadCursors(): Promise<CrawlCursorEntry[]> {
  try {
    return JSON.parse(await fs.readFile(CURSORS_PATH, "utf8"));
  } catch {
    return [];
  }
}

export async function saveCursors(list: CrawlCursorEntry[]): Promise<void> {
  await ensureDir(path.dirname(CURSORS_PATH));
  await fs.writeFile(CURSORS_PATH, JSON.stringify(list, null, 2) + "\n", "utf8");
}

export async function upsertCursor(entry: CrawlCursorEntry): Promise<void> {
  const list = await loadCursors();
  const idx = list.findIndex((c) => c.cursorKey === entry.cursorKey);
  if (idx >= 0) list[idx] = entry;
  else list.push(entry);
  await saveCursors(list);
}

export async function recordCursorBlock(
  base: Omit<CrawlCursorEntry, "status" | "updatedAt" | "consecutiveBlocks" | "nextRetryAfter">,
  prev?: CrawlCursorEntry
): Promise<void> {
  const strikes = (prev?.consecutiveBlocks ?? 0) + 1;
  const onUnproxiedAzure = isUnproxiedAzureRunner();

  let status: CrawlCursorEntry["status"] = "blocked";
  let waitMinutes = 30;

  if (strikes === 1) waitMinutes = 30;
  else if (strikes === 2) waitMinutes = 120;
  else if (strikes >= 3 && base.totalHarvested === 0 && onUnproxiedAzure) {
    status = "asn_quarantined";
    waitMinutes = 24 * 60;
  } else {
    waitMinutes = 480;
  }

  const nextRetryAfter = new Date(Date.now() + waitMinutes * 60_000).toISOString();
  await upsertCursor({
    ...base,
    status,
    consecutiveBlocks: strikes,
    nextRetryAfter,
    updatedAt: new Date().toISOString(),
  });
}

export async function loadRunHistory(): Promise<RunHistoryEntry[]> {
  try {
    return JSON.parse(await fs.readFile(RUNS_PATH, "utf8"));
  } catch {
    return [];
  }
}

export async function appendRunHistory(run: RunHistoryEntry): Promise<void> {
  await ensureDir(path.dirname(RUNS_PATH));
  const list = await loadRunHistory();
  list.unshift(run);
  await fs.writeFile(RUNS_PATH, JSON.stringify(list.slice(0, 100), null, 2) + "\n", "utf8");
}
