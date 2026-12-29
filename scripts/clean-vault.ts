import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  AppearanceRecord,
  CanonicalQuestionRecord,
  PassageRecord,
} from "./lib/types.js";
import { buildFingerprint, findMatchingClone, QuestionFingerprint } from "./lib/dedupe.js";
import { VALID_SENIOR_SUBJECT_CODES } from "./lib/normalize.js";
import { loadCursors, saveCursors } from "./lib/git-vault.js";
import { loadRuntimeConfigSync } from "./lib/http.js";
import { buildAndWritePublicTelemetry } from "./3-build-telemetry.js";
import { linkSamOyeDiagrams } from "./link-sam-oye-diagrams.js";
import { linkCampusGuideDiagrams } from "./link-campusguide-diagrams.js";

export const TARGET_CLEAN_REVISION = "3.9.0-capture-gaps-closed";

const BANNED_SOURCE_PREFIXES = ["gh-tree:Rila-JAMB-CBT:", "nigerianscholars:"];
const MAX_SQL_BATCH_BYTES = 5 * 1024 * 1024;

function sqlLit(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "number") return Number.isFinite(val) ? String(val) : "NULL";
  return `'${String(val).replace(/'/g, "''")}'`;
}

function extractShardSubject(filename: string): string {
  const m = filename.match(/^([A-Z_]+)-\d{3}\.jsonl$/);
  return m ? m[1] : "";
}

async function readJsonlFile<T>(filePath: string): Promise<T[]> {
  if (!fsSync.existsSync(filePath)) return [];
  const raw = await fs.readFile(filePath, "utf8");
  const out: T[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    out.push(JSON.parse(trimmed) as T);
  }
  return out;
}

async function writeJsonlOrDeleteIfEmpty<T>(filePath: string, rows: T[]): Promise<void> {
  if (rows.length === 0) {
    await fs.unlink(filePath).catch(() => {});
    return;
  }
  const content = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  await fs.writeFile(filePath, content, "utf8");
}

/**
 * Validates canonical question quality:
 *  - Drops explicit OCR incomplete placeholders (`*****incomplete question...`) and tiny `<6` char stems.
 *  - Drops broken blank-option MCQs (e.g. diagram-option questions whose choices trimmed to 0-1 options)
 *    even if earlier ingestion mislabeled them `THEORY` while carrying a single-letter `A-E` answer key.
 *  - Drops MCQs whose verified single-letter key `A-E` does not match any non-empty option key.
 */
export function isQuestionQualityValid(q: CanonicalQuestionRecord): boolean {
  const stem = (q.stemMd ?? "").trim();
  if (stem.length < 6) return false;
  if (/\*{2,}\s*incomplete\b/i.test(stem)) return false;

  const nonEmptyOpts = (q.options ?? []).filter((o) => (o.textMd ?? "").trim().length > 0);
  const ans = (q.verifiedAnswer ?? "").trim().toUpperCase();
  const hasMcqLetterKey = /^[A-E]$/.test(ans);

  if (q.paperType === "OBJ" && nonEmptyOpts.length < 2) return false;
  if (hasMcqLetterKey && nonEmptyOpts.length < 2) return false;
  if (hasMcqLetterKey && !nonEmptyOpts.some((o) => o.key.trim().toUpperCase() === ans)) return false;

  q.options = nonEmptyOpts;
  return true;
}

/**
 * Moves the 47 misplaced `questionsphy2007.py` items out of `BIO-001.jsonl` into `PHY-001.jsonl`,
 * deduplicating via 64-bit SimHash against existing `PHY` questions (such as `questionsphy2007.json`).
 */
async function rerouteMisplacedPhysicsFromBiology(): Promise<{
  movedAppearances: number;
  migratedNewPhyQuestions: number;
  mergedIntoExistingPhy: number;
}> {
  const bioAppPath = path.resolve("vault/appearances/BIO-001.jsonl");
  const bioQPath = path.resolve("vault/questions/BIO-001.jsonl");
  const bioFpPath = path.resolve("vault/fingerprints/BIO-001.jsonl");

  const phyAppPath = path.resolve("vault/appearances/PHY-001.jsonl");
  const phyQPath = path.resolve("vault/questions/PHY-001.jsonl");
  const phyFpPath = path.resolve("vault/fingerprints/PHY-001.jsonl");

  if (!fsSync.existsSync(bioAppPath) || !fsSync.existsSync(phyQPath)) {
    return { movedAppearances: 0, migratedNewPhyQuestions: 0, mergedIntoExistingPhy: 0 };
  }

  const bioApps = await readJsonlFile<AppearanceRecord>(bioAppPath);
  const misplacedApps = bioApps.filter((a) => (a.sourceId ?? "").includes("questionsphy2007.py"));
  if (misplacedApps.length === 0) {
    return { movedAppearances: 0, migratedNewPhyQuestions: 0, mergedIntoExistingPhy: 0 };
  }

  const keptBioApps = bioApps.filter((a) => !(a.sourceId ?? "").includes("questionsphy2007.py"));
  const stillReferencedInBio = new Set(keptBioApps.map((a) => a.canonicalQuestionId));

  const bioQuestions = await readJsonlFile<CanonicalQuestionRecord>(bioQPath);
  const bioFps = await readJsonlFile<QuestionFingerprint>(bioFpPath);
  const bioQMap = new Map(bioQuestions.map((q) => [q.id, q]));

  const phyApps = await readJsonlFile<AppearanceRecord>(phyAppPath);
  const phyQuestions = await readJsonlFile<CanonicalQuestionRecord>(phyQPath);
  const phyFps = await readJsonlFile<QuestionFingerprint>(phyFpPath);

  const phyExactMap = new Map<string, QuestionFingerprint>();
  for (const fp of phyFps) phyExactMap.set(fp.exactHash, fp);
  const knownPhySourceIds = new Set(phyApps.map((a) => a.sourceId));

  let movedAppearances = 0;
  let migratedNewPhyQuestions = 0;
  let mergedIntoExistingPhy = 0;

  for (const app of misplacedApps) {
    const bioQ = bioQMap.get(app.canonicalQuestionId);
    if (!bioQ || !isQuestionQualityValid(bioQ)) continue;

    const candFp = buildFingerprint("tmp", bioQ.stemMd, bioQ.options, bioQ.verifiedAnswer ?? "");
    const matchedPhy = findMatchingClone(candFp, phyFps, phyExactMap);

    let targetPhyId: string;
    if (matchedPhy) {
      targetPhyId = matchedPhy.canonicalId;
      mergedIntoExistingPhy++;
    } else {
      targetPhyId = bioQ.id.startsWith("q_bio_")
        ? bioQ.id.replace(/^q_bio_/, "q_phy_")
        : `q_phy_${crypto.randomUUID().slice(0, 12)}`;
      const migratedQ: CanonicalQuestionRecord = {
        ...bioQ,
        id: targetPhyId,
        subjectCode: "PHY",
        syllabusTopicSlug: (bioQ.syllabusTopicSlug || "phy/general").replace(/^bio\//i, "phy/"),
      };
      phyQuestions.push(migratedQ);

      const savedFp: QuestionFingerprint = { ...candFp, canonicalId: targetPhyId };
      phyFps.push(savedFp);
      phyExactMap.set(savedFp.exactHash, savedFp);
      migratedNewPhyQuestions++;
    }

    if (!knownPhySourceIds.has(app.sourceId)) {
      knownPhySourceIds.add(app.sourceId);
      phyApps.push({
        ...app,
        canonicalQuestionId: targetPhyId,
        subjectCode: "PHY",
      });
      movedAppearances++;
    }
  }

  const keptBioQuestions = bioQuestions.filter((q) => stillReferencedInBio.has(q.id));
  const keptBioFps = bioFps.filter((fp) => stillReferencedInBio.has(fp.canonicalId));

  await writeJsonlOrDeleteIfEmpty(bioAppPath, keptBioApps);
  await writeJsonlOrDeleteIfEmpty(bioQPath, keptBioQuestions);
  await writeJsonlOrDeleteIfEmpty(bioFpPath, keptBioFps);

  await writeJsonlOrDeleteIfEmpty(phyAppPath, phyApps);
  await writeJsonlOrDeleteIfEmpty(phyQPath, phyQuestions);
  await writeJsonlOrDeleteIfEmpty(phyFpPath, phyFps);

  console.log(
    `[CleanVault] Re-routed ${movedAppearances} misplaced questionsphy2007.py items from BIO -> PHY (+${migratedNewPhyQuestions} migrated PHY canonicals, ${mergedIntoExistingPhy} merged as PHY clones).`
  );

  return { movedAppearances, migratedNewPhyQuestions, mergedIntoExistingPhy };
}

export async function rebuildSqlBatchesFromSanitizedVault(): Promise<number> {
  const sqlDir = path.resolve("vault/sql-batches");
  await fs.mkdir(sqlDir, { recursive: true });

  for (const existing of await fs.readdir(sqlDir)) {
    if (existing.endsWith(".sql")) {
      await fs.unlink(path.join(sqlDir, existing)).catch(() => {});
    }
  }

  let batchIdx = 1;
  let currentBytes = 0;
  let currentLines: string[] = [];

  const flushBatch = async () => {
    if (currentLines.length === 0) return;
    const outPath = path.join(sqlDir, `batch-${String(batchIdx).padStart(4, "0")}.sql`);
    await fs.writeFile(outPath, currentLines.join("\n") + "\n", "utf8");
    batchIdx++;
    currentBytes = 0;
    currentLines = [];
  };

  const pushStmt = async (stmt: string) => {
    const byteLen = Buffer.byteLength(stmt, "utf8") + 1;
    if (currentBytes + byteLen > MAX_SQL_BATCH_BYTES && currentLines.length > 0) {
      await flushBatch();
    }
    currentLines.push(stmt);
    currentBytes += byteLen;
  };

  const pasDir = path.resolve("vault/passages");
  if (fsSync.existsSync(pasDir)) {
    for (const file of (await fs.readdir(pasDir)).filter((f) => f.endsWith(".jsonl")).sort()) {
      for (const p of await readJsonlFile<PassageRecord>(path.join(pasDir, file))) {
        await pushStmt(
          `INSERT OR IGNORE INTO passages (id, subject_code, passage_type, title, body_md, content_hash, created_at) VALUES (${sqlLit(p.id)}, ${sqlLit(p.subjectCode)}, ${sqlLit(p.passageType)}, ${sqlLit(p.title)}, ${sqlLit(p.bodyMd)}, ${sqlLit(p.contentHash)}, ${sqlLit(p.createdAt)});`
        );
      }
    }
  }

  const qDir = path.resolve("vault/questions");
  if (fsSync.existsSync(qDir)) {
    for (const file of (await fs.readdir(qDir)).filter((f) => f.endsWith(".jsonl")).sort()) {
      for (const q of await readJsonlFile<CanonicalQuestionRecord>(path.join(qDir, file))) {
        await pushStmt(
          `INSERT OR IGNORE INTO canonical_questions (id, subject_code, paper_type, passage_id, section_instruction, stem_md, options_json, verified_answer, explanation_md, syllabus_topic_slug, difficulty, key_status, source_kind, created_at) VALUES (${sqlLit(q.id)}, ${sqlLit(q.subjectCode)}, ${sqlLit(q.paperType)}, ${sqlLit(q.passageId)}, ${sqlLit(q.sectionInstruction)}, ${sqlLit(q.stemMd)}, ${sqlLit(JSON.stringify(q.options))}, ${sqlLit(q.verifiedAnswer)}, ${sqlLit(q.explanationMd)}, ${sqlLit(q.syllabusTopicSlug)}, ${q.difficulty ?? 2}, ${sqlLit(q.keyStatus)}, 'historical', ${sqlLit(q.createdAt)});`
        );
        for (const a of q.assets ?? []) {
          await pushStmt(
            `INSERT OR IGNORE INTO question_assets (id, canonical_question_id, placement, repo_path, width, height, alt_text) VALUES (${sqlLit(a.id)}, ${sqlLit(a.canonicalQuestionId)}, ${sqlLit(a.placement)}, ${sqlLit(a.repoPath)}, ${sqlLit(a.width)}, ${sqlLit(a.height)}, ${sqlLit(a.altText)});`
          );
        }
      }
    }
  }

  const appDir = path.resolve("vault/appearances");
  if (fsSync.existsSync(appDir)) {
    for (const file of (await fs.readdir(appDir)).filter((f) => f.endsWith(".jsonl")).sort()) {
      for (const app of await readJsonlFile<AppearanceRecord>(path.join(appDir, file))) {
        await pushStmt(
          `INSERT OR IGNORE INTO question_appearances (id, canonical_question_id, exam_body, exam_variant, institution_code, faculty_code, exam_year, question_number, printed_answer) VALUES (${sqlLit(app.id)}, ${sqlLit(app.canonicalQuestionId)}, ${sqlLit(app.examBody)}, ${sqlLit(app.examVariant)}, ${sqlLit(app.institutionCode)}, ${sqlLit(app.facultyCode)}, ${sqlLit(app.examYear)}, ${sqlLit(app.questionNumber)}, ${sqlLit(app.printedAnswer)});`
        );
      }
    }
  }

  await flushBatch();
  return batchIdx - 1;
}

export async function ensureVaultSanitized(options: { force?: boolean; updateTelemetry?: boolean } = {}): Promise<{
  ran: boolean;
  reroutedBioToPhy: number;
  purgedAppearances: number;
  purgedQuestions: number;
  purgedFingerprints: number;
  diagramsLinked: number;
  sqlBatchesRebuilt: number;
}> {
  const cfg = loadRuntimeConfigSync();
  if (!options.force && cfg.cleanRevision === TARGET_CLEAN_REVISION) {
    return {
      ran: false,
      reroutedBioToPhy: 0,
      purgedAppearances: 0,
      purgedQuestions: 0,
      purgedFingerprints: 0,
      diagramsLinked: 0,
      sqlBatchesRebuilt: 0,
    };
  }

  await fs.unlink(path.resolve("vault/ledger/booklets.json")).catch(() => {});

  // 1. Re-route misplaced WAEC 2007 Physics questions out of BIO into PHY
  const rerouteStats = await rerouteMisplacedPhysicsFromBiology();

  let purgedAppearances = 0;
  let purgedQuestions = 0;
  let purgedFingerprints = 0;

  // 2. Evaluate question quality across all shards first (catches blank-option & incomplete OCR questions)
  const qualityPassingIds = new Set<string>();
  const qDir = path.resolve("vault/questions");
  if (fsSync.existsSync(qDir)) {
    for (const file of (await fs.readdir(qDir)).filter((f) => f.endsWith(".jsonl")).sort()) {
      const subj = extractShardSubject(file);
      if (!VALID_SENIOR_SUBJECT_CODES.has(subj)) continue;
      for (const q of await readJsonlFile<CanonicalQuestionRecord>(path.join(qDir, file))) {
        if (isQuestionQualityValid(q)) {
          qualityPassingIds.add(q.id);
        }
      }
    }
  }

  // 3. Filter appearances against banned prefixes AND qualityPassingIds
  const validCanonicalIds = new Set<string>();
  const appDir = path.resolve("vault/appearances");
  if (fsSync.existsSync(appDir)) {
    for (const file of (await fs.readdir(appDir)).filter((f) => f.endsWith(".jsonl")).sort()) {
      const full = path.join(appDir, file);
      const subj = extractShardSubject(file);
      const rows = await readJsonlFile<AppearanceRecord>(full);

      if (!VALID_SENIOR_SUBJECT_CODES.has(subj)) {
        purgedAppearances += rows.length;
        await fs.unlink(full).catch(() => {});
        continue;
      }

      const kept = rows.filter((a) => {
        const banned = BANNED_SOURCE_PREFIXES.some((pref) => (a.sourceId ?? "").startsWith(pref));
        const validSubj = VALID_SENIOR_SUBJECT_CODES.has(a.subjectCode);
        const validQuality = qualityPassingIds.has(a.canonicalQuestionId);
        if (banned || !validSubj || !validQuality) return false;
        validCanonicalIds.add(a.canonicalQuestionId);
        return true;
      });

      if (kept.length !== rows.length) {
        purgedAppearances += rows.length - kept.length;
        await writeJsonlOrDeleteIfEmpty(full, kept);
      }
    }
  }

  // 4. Write sanitized canonical questions
  if (fsSync.existsSync(qDir)) {
    for (const file of (await fs.readdir(qDir)).filter((f) => f.endsWith(".jsonl")).sort()) {
      const full = path.join(qDir, file);
      const subj = extractShardSubject(file);
      const rows = await readJsonlFile<CanonicalQuestionRecord>(full);

      if (!VALID_SENIOR_SUBJECT_CODES.has(subj)) {
        purgedQuestions += rows.length;
        await fs.unlink(full).catch(() => {});
        continue;
      }

      const kept = rows.filter((q) => isQuestionQualityValid(q) && validCanonicalIds.has(q.id));
      if (kept.length !== rows.length) {
        purgedQuestions += rows.length - kept.length;
        await writeJsonlOrDeleteIfEmpty(full, kept);
      }
    }
  }

  // 5. Sync SimHash fingerprints 1-to-1 with surviving canonical questions
  const fpDir = path.resolve("vault/fingerprints");
  if (fsSync.existsSync(fpDir)) {
    for (const file of (await fs.readdir(fpDir)).filter((f) => f.endsWith(".jsonl")).sort()) {
      const full = path.join(fpDir, file);
      const subj = extractShardSubject(file);
      const rows = await readJsonlFile<QuestionFingerprint>(full);

      if (!VALID_SENIOR_SUBJECT_CODES.has(subj)) {
        purgedFingerprints += rows.length;
        await fs.unlink(full).catch(() => {});
        continue;
      }

      const kept = rows.filter((fp) => validCanonicalIds.has(fp.canonicalId));
      if (kept.length !== rows.length) {
        purgedFingerprints += rows.length - kept.length;
        await writeJsonlOrDeleteIfEmpty(full, kept);
      }
    }
  }

  // 6. Clean retired cursors
  const cursors = await loadCursors();
  const keptCursors = cursors.filter(
    (c) =>
      !c.cursorKey.startsWith("gh-tree:Rila-JAMB-CBT") &&
      !c.cursorKey.startsWith("nigerianscholars:") &&
      (c.source as string) !== "nigerian-scholars"
  );
  if (keptCursors.length !== cursors.length) {
    await saveCursors(keptCursors);
  }

  // 7. Deterministically link CampusGuide & sam-oye diagrams as WebP assets before rebuilding SQL batches
  const cgDiagStats = await linkCampusGuideDiagrams({ maxWallClockMs: 110_000 });
  const diagStats = await linkSamOyeDiagrams({ maxWallClockMs: 110_000 });
  const totalDiagLinked = cgDiagStats.questionsLinked + diagStats.questionsLinked;

  // 8. Rebuild clean 5 MB SQL batch files with updated PHY/BIO shards, purged blank-option Qs, and new question_assets
  const sqlBatchesRebuilt = await rebuildSqlBatchesFromSanitizedVault();

  cfg.cleanRevision = TARGET_CLEAN_REVISION;
  cfg.updatedAt = new Date().toISOString();
  cfg.lastTuningAction = `Sanitized v3.9 (${rerouteStats.movedAppearances} BIO->PHY rerouted, -${purgedQuestions} blank-option/incomplete Qs, +${totalDiagLinked} WebP diagrams linked, ${sqlBatchesRebuilt} SQL batches rebuilt).`;
  const cfgPath = path.resolve("vault/ledger/runtime-config.json");
  await fs.mkdir(path.dirname(cfgPath), { recursive: true });
  await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");

  if (options.updateTelemetry) {
    await buildAndWritePublicTelemetry("healthy", "clean-vault");
  }

  console.log(
    `[CleanVault] Complete (${TARGET_CLEAN_REVISION}): rerouted ${rerouteStats.movedAppearances} BIO->PHY, purged ${purgedQuestions} broken Qs / ${purgedAppearances} appearances, linked ${totalDiagLinked} WebP diagrams, rebuilt ${sqlBatchesRebuilt} SQL batches.`
  );

  return {
    ran: true,
    reroutedBioToPhy: rerouteStats.movedAppearances,
    purgedAppearances,
    purgedQuestions,
    purgedFingerprints,
    diagramsLinked: totalDiagLinked,
    sqlBatchesRebuilt,
  };
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve("scripts/clean-vault.ts");
if (isMainModule) {
  const force = process.argv.includes("--force");
  ensureVaultSanitized({ force, updateTelemetry: true }).catch((err) => {
    console.error("[CleanVault] Failed:", err);
    process.exit(1);
  });
}
