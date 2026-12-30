import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import pLimit from "p-limit";
import { AppearanceRecord, AssetRecord, CanonicalQuestionRecord, PassageRecord } from "./lib/types.js";
import { classifyQuestionCapture, CaptureAuditStatus } from "./audit-capture.js";
import { appendShardedJsonlBatch, downloadUniqueDiagrams } from "./lib/git-vault.js";
import { buildFingerprint } from "./lib/dedupe.js";
import { cleanHtmlFragmentToMd } from "./lib/normalize.js";
import { resolvePhotoUrls } from "./harvesters/huggingface-datasets.js";
import { fetchSchoolNgrDetailDiagrams, SCHOOLNGR_BASE } from "./harvesters/schoolngr-classroom.js";
import { USER_AGENT_POOL } from "./lib/http.js";
import { buildAndWritePublicTelemetry } from "./3-build-telemetry.js";

/**
 * Nigeria-scoped capture-gap closure (JAMB, WAEC, NECO, POST_UTME, BECE only).
 *
 * Foreign/international datasets (MMLU, RACE, NEET, USMLE, SAT, ...) and mixed
 * Nigerian+foreign canonical questions are never modified or quarantined.
 *
 * Deterministic recovery order:
 *   1. Repair OCR artifacts in place (\extbf, mojibake naira marks, bracket typos).
 *   2. Recover missing passages / options / diagrams from the public asogwa SQLite DB
 *      via the exact `hf:asogwa:<SUBJ>:<question_id>` source ID.
 *   3. Backfill missing SchoolNGR diagrams from their public detail pages.
 *   4. Quarantine anything still defective to `vault/ledger/capture-quarantine.jsonl`
 *      and remove it consistently from questions, appearances, fingerprints and SQL.
 */

const NIGERIAN_EXAM_BODIES = new Set(["JAMB", "WAEC", "NECO", "POST_UTME", "BECE"]);
const QUARANTINE_PATH = path.resolve("vault/ledger/capture-quarantine.jsonl");
const TRIED_DIAGRAMS_PATH = path.resolve("vault/ledger/diagram-backfill-tried.json");
const ASOGWA_DB_URL =
  "https://huggingface.co/datasets/asogwa001/nigerian-national-exams-pq/resolve/main/questions_1.db";

interface AsogwaRow {
  id: number;
  question_id: number;
  ref_id: number;
  question: string;
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  option_e: string;
  photo: string;
  editor_images: string;
}

interface GapCandidate {
  q: CanonicalQuestionRecord;
  status: CaptureAuditStatus;
  asogwaSourceIds: string[];
  schoolngrSourceIds: string[];
}

interface QuarantineEntry {
  quarantinedAt: string;
  reason: CaptureAuditStatus | string;
  question: CanonicalQuestionRecord;
  appearances: AppearanceRecord[];
}

function parseArgs() {
  const idx = (flag: string) => process.argv.indexOf(flag);
  const value = (flag: string) => {
    const i = idx(flag);
    return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : "";
  };
  return {
    dryRun: process.argv.includes("--dry-run"),
    asogwaDb: value("--asogwa-db"),
    maxSchoolNgr: Number(value("--max-schoolngr") || "200"),
  };
}

async function* streamJsonl<T>(filePath: string): AsyncGenerator<T> {
  const rl = readline.createInterface({
    input: fsSync.createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    const t = line.trim();
    if (t) yield JSON.parse(t) as T;
  }
}

async function rewriteJsonlExcludingAndUpdating(
  filePath: string,
  excludeIds: Set<string>,
  replacements: Map<string, string>
): Promise<{ kept: number; removed: number; replaced: number }> {
  let kept = 0;
  let removed = 0;
  let replaced = 0;
  const tmpPath = `${filePath}.fillgaps.tmp`;
  const out = fsSync.createWriteStream(tmpPath, { encoding: "utf8" });
  const rl = readline.createInterface({
    input: fsSync.createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let id = "";
    try {
      const obj = JSON.parse(trimmed) as {
        id?: string;
        canonicalQuestionId?: string;
        canonicalId?: string;
      };
      // questions use `id`; appearances carry `canonicalQuestionId`; fingerprints carry `canonicalId`.
      id = obj.canonicalId ?? obj.canonicalQuestionId ?? obj.id ?? "";
    } catch {
      // preserve unparseable line verbatim
      out.write(trimmed + "\n");
      kept++;
      continue;
    }
    if (id && excludeIds.has(id)) {
      removed++;
      continue;
    }
    const repl = id ? replacements.get(id) : undefined;
    if (repl !== undefined) {
      out.write(repl + "\n");
      replaced++;
    } else {
      out.write(trimmed + "\n");
    }
    kept++;
  }
  await new Promise<void>((resolve, reject) => {
    out.on("finish", resolve);
    out.on("error", reject);
    out.end();
  });
  if (kept === 0) await fs.unlink(filePath).catch(() => {});
  else await fs.rename(tmpPath, filePath);
  return { kept, removed, replaced };
}

function sqlLit(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "number") return Number.isFinite(val) ? String(val) : "NULL";
  return `'${String(val).replace(/'/g, "''")}'`;
}

function canonicalQuestionInsertSql(q: CanonicalQuestionRecord): string {
  return `INSERT OR IGNORE INTO canonical_questions (id, subject_code, paper_type, passage_id, section_instruction, stem_md, options_json, verified_answer, explanation_md, syllabus_topic_slug, difficulty, key_status, source_kind, created_at) VALUES (${sqlLit(q.id)}, ${sqlLit(q.subjectCode)}, ${sqlLit(q.paperType)}, ${sqlLit(q.passageId)}, ${sqlLit(q.sectionInstruction)}, ${sqlLit(q.stemMd)}, ${sqlLit(JSON.stringify(q.options))}, ${sqlLit(q.verifiedAnswer)}, ${sqlLit(q.explanationMd)}, ${sqlLit(q.syllabusTopicSlug)}, ${q.difficulty ?? 2}, ${sqlLit(q.keyStatus)}, 'historical', ${sqlLit(q.createdAt)});`;
}

function assetInsertSql(a: AssetRecord): string {
  return `INSERT OR IGNORE INTO question_assets (id, canonical_question_id, placement, repo_path, width, height, alt_text) VALUES (${sqlLit(a.id)}, ${sqlLit(a.canonicalQuestionId)}, ${sqlLit(a.placement)}, ${sqlLit(a.repoPath)}, ${sqlLit(a.width)}, ${sqlLit(a.height)}, ${sqlLit(a.altText)});`;
}

function passageInsertSql(p: PassageRecord): string {
  return `INSERT OR IGNORE INTO passages (id, subject_code, passage_type, title, body_md, content_hash, created_at) VALUES (${sqlLit(p.id)}, ${sqlLit(p.subjectCode)}, ${sqlLit(p.passageType)}, ${sqlLit(p.title)}, ${sqlLit(p.bodyMd)}, ${sqlLit(p.contentHash)}, ${sqlLit(p.createdAt)});`;
}

function unquoteSql(s: string): string {
  return s.slice(1, -1).replace(/''/g, "'");
}

/**
 * Splits a SQL batch file into complete statements. Statements may contain raw
 * newlines inside string literals (question stems, explanations, tables), so a
 * line-based split corrupts them. This scanner tracks single-quoted strings
 * (including '' escapes) and only terminates a statement on an unquoted ';'.
 */
function splitSqlStatements(content: string): string[] {
  const statements: string[] = [];
  let start = -1;
  let inStr = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (start === -1) {
      if (ch === "\n" || ch === "\r" || ch === " " || ch === "\t") continue;
      start = i;
    }
    if (inStr) {
      if (ch === "'") {
        if (content[i + 1] === "'") i++;
        else inStr = false;
      }
    } else if (ch === "'") {
      inStr = true;
    } else if (ch === ";") {
      statements.push(content.slice(start, i + 1));
      start = -1;
    }
  }
  if (start !== -1) statements.push(content.slice(start));
  return statements;
}

/**
 * In-place SQL consistency pass. Avoids rewriting the entire ~1.6 GB of SQL
 * batches: drops quarantined canonical_questions / question_assets /
 * question_appearances rows, replaces repaired canonical_questions rows, and
 * writes new passages / assets to one sidecar batch.
 */
async function patchSqlBatchesForGapClosure(params: {
  quarantineQuestionIds: Set<string>;
  quarantineAppearanceIds: Set<string>;
  repairedQuestions: CanonicalQuestionRecord[];
  newPassages: PassageRecord[];
  newAssets: AssetRecord[];
}): Promise<{ filesChanged: number; removedLines: number; replacedLines: number; sidecarBatch: string | null }> {
  const sqlDir = path.resolve("vault/sql-batches");
  if (!fsSync.existsSync(sqlDir)) {
    return { filesChanged: 0, removedLines: 0, replacedLines: 0, sidecarBatch: null };
  }
  const repairedById = new Map<string, CanonicalQuestionRecord>();
  for (const q of params.repairedQuestions) repairedById.set(q.id, q);

  const files = (await fs.readdir(sqlDir)).filter((f) => f.endsWith(".sql")).sort();
  let maxBatchNum = 0;
  for (const f of files) {
    const m = f.match(/^batch-(\d+)\.sql$/);
    if (m) maxBatchNum = Math.max(maxBatchNum, Number(m[1]));
  }
  const sidecarName = `batch-${String(maxBatchNum + 1).padStart(4, "0")}.sql`;
  const sidecarPath = path.join(sqlDir, sidecarName);

  let filesChanged = 0;
  let removedLines = 0;
  let replacedLines = 0;

  for (const f of files) {
    const fullPath = path.join(sqlDir, f);
    const raw = await fs.readFile(fullPath, "utf8");
    const statements = splitSqlStatements(raw);
    const out: string[] = [];
    let changed = false;
    let removedHere = 0;

    for (const stmt of statements) {
      if (stmt.startsWith("INSERT OR IGNORE INTO canonical_questions (")) {
        const m = stmt.match(/VALUES \(('(?:[^']|'')*')/);
        const id = m ? unquoteSql(m[1]) : "";
        if (id && params.quarantineQuestionIds.has(id)) {
          removedLines++;
          removedHere++;
          changed = true;
          continue;
        }
        if (id && repairedById.has(id)) {
          out.push(canonicalQuestionInsertSql(repairedById.get(id)!));
          replacedLines++;
          changed = true;
          continue;
        }
      } else if (stmt.startsWith("INSERT OR IGNORE INTO question_assets (")) {
        const m = stmt.match(/VALUES \(('(?:[^']|'')*)',\s*('(?:[^']|'')*')/);
        const qid = m ? unquoteSql(m[2]) : "";
        if (qid && params.quarantineQuestionIds.has(qid)) {
          removedLines++;
          removedHere++;
          changed = true;
          continue;
        }
      } else if (stmt.startsWith("INSERT OR IGNORE INTO question_appearances (")) {
        const m = stmt.match(/VALUES \(('(?:[^']|'')*')/);
        const aid = m ? unquoteSql(m[1]) : "";
        if (aid && params.quarantineAppearanceIds.has(aid)) {
          removedLines++;
          removedHere++;
          changed = true;
          continue;
        }
      }
      out.push(stmt);
    }

    if (out.length !== statements.length - removedHere) {
      throw new Error(`SQL statement count mismatch in ${f}: ${out.length} vs ${statements.length - removedHere}`);
    }
    if (changed) {
      await fs.writeFile(fullPath, out.join("\n") + (out.length > 0 ? "\n" : ""), "utf8");
      filesChanged++;
    }
  }

  const sidecarLines: string[] = [];
  for (const p of params.newPassages) sidecarLines.push(passageInsertSql(p));
  for (const a of params.newAssets) sidecarLines.push(assetInsertSql(a));

  let sidecarEntry: string | null = null;
  if (sidecarLines.length > 0) {
    await fs.writeFile(sidecarPath, sidecarLines.join("\n") + "\n", "utf8");
    sidecarEntry = sidecarName;
  } else if (fsSync.existsSync(sidecarPath)) {
    await fs.unlink(sidecarPath).catch(() => {});
  }

  return { filesChanged, removedLines, replacedLines, sidecarBatch: sidecarEntry };
}

function repairOcrText(text: string): string {
  return text
    .replace(/â‚¦/g, "₦")
    .replace(/\\extbf\{/g, "\\textbf{")
    .replace(/\\extit\{/g, "\\textit{")
    .replace(/\[\s*(\d+)\s*marks\}/gi, " [$1 marks]")
    .replace(/\{(\d+)\s*marks\]/gi, " [$1 marks]")
    .replace(/\{([a-e])\)\s*\./gi, " ($1).")
    .replace(/\{([a-e])\}\s*\./gi, " ($1).");
}

function applyOcrRepair(q: CanonicalQuestionRecord): CanonicalQuestionRecord {
  const stemMd = repairOcrText(q.stemMd ?? "");
  const options = (q.options ?? []).map((o) => ({
    ...o,
    textMd: repairOcrText(o.textMd ?? ""),
  }));
  return { ...q, stemMd, options };
}

function buildSchoolNgrDetailUrl(sourceId: string): string | null {
  if (!sourceId.startsWith("schoolngr:")) return null;
  const parts = sourceId.split(":");
  if (parts.length < 3) return null;
  const qId = parts[parts.length - 1];
  if (!/^\d+$/.test(qId)) return null;
  const slug = parts.slice(1, -1).join(":").replace(/^post-utme\//, "");
  return `${SCHOOLNGR_BASE}/classroom/${slug}/${qId}`;
}

async function ensureAsogwaDb(explicitPath: string): Promise<string | null> {
  const dest = explicitPath || path.join(os.tmpdir(), "hf-asogwa-questions_1.db");
  if (fsSync.existsSync(dest) && (await fs.stat(dest)).size > 40_000_000) return dest;
  if (explicitPath) return null;
  try {
    console.log(`[FillGaps] Downloading asogwa SQLite DB (${ASOGWA_DB_URL})...`);
    const res = await fetch(ASOGWA_DB_URL, {
      headers: { "User-Agent": "ExamVaultGapFiller/3.9" },
      signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1_000_000) return null;
    const tmp = `${dest}.fillgaps.tmp`;
    await fs.writeFile(tmp, buf);
    await fs.rename(tmp, dest);
    return dest;
  } catch (err) {
    console.warn("[FillGaps] Could not download asogwa DB:", err);
    return null;
  }
}

export async function fillNigeriaCaptureGaps(options: {
  dryRun?: boolean;
  asogwaDb?: string;
  maxSchoolNgr?: number;
} = {}) {
  const dryRun = Boolean(options.dryRun);
  const stats = {
    scopedNigerianQuestions: 0,
    skippedMixedOrForeign: 0,
    originalGaps: { ocr_corrupted: 0, incomplete_options: 0, missing_diagram: 0, missing_passage: 0 },
    repairedOcr: 0,
    recoveredPassages: 0,
    recoveredOptions: 0,
    recoveredAsogwaDiagrams: 0,
    recoveredSchoolNgrDiagrams: 0,
    quarantined: 0,
    quarantinedByReason: { ocr_corrupted: 0, incomplete_options: 0, missing_diagram: 0, missing_passage: 0 },
    remainingGaps: { ocr_corrupted: 0, incomplete_options: 0, missing_diagram: 0, missing_passage: 0, capture_verified: 0 },
  };

  // 1. Index appearances by canonical question (Nigeria scope check + provenance)
  const examBodiesByQ = new Map<string, Set<string>>();
  const appearancesByQ = new Map<string, AppearanceRecord[]>();
  const asogwaIdsByQ = new Map<string, string[]>();
  const schoolngrIdsByQ = new Map<string, string[]>();
  const appDir = path.resolve("vault/appearances");
  for (const f of (await fs.readdir(appDir)).filter((x) => x.endsWith(".jsonl")).sort()) {
    for await (const app of streamJsonl<AppearanceRecord>(path.join(appDir, f))) {
      let bodies = examBodiesByQ.get(app.canonicalQuestionId);
      if (!bodies) { bodies = new Set(); examBodiesByQ.set(app.canonicalQuestionId, bodies); }
      bodies.add(app.examBody);
      let apps = appearancesByQ.get(app.canonicalQuestionId);
      if (!apps) { apps = []; appearancesByQ.set(app.canonicalQuestionId, apps); }
      apps.push(app);

      const sid = String(app.sourceId ?? "");
      if (sid.startsWith("hf:asogwa:")) {
        const list = asogwaIdsByQ.get(app.canonicalQuestionId) ?? [];
        if (!list.includes(sid)) list.push(sid);
        asogwaIdsByQ.set(app.canonicalQuestionId, list);
      } else if (sid.startsWith("schoolngr:")) {
        const list = schoolngrIdsByQ.get(app.canonicalQuestionId) ?? [];
        if (!list.includes(sid)) list.push(sid);
        schoolngrIdsByQ.set(app.canonicalQuestionId, list);
      }
    }
  }

  // 2. Known passage IDs
  const knownPassageIds = new Set<string>();
  const pasDir = path.resolve("vault/passages");
  if (fsSync.existsSync(pasDir)) {
    for (const f of (await fs.readdir(pasDir)).filter((x) => x.endsWith(".jsonl")).sort()) {
      for await (const p of streamJsonl<PassageRecord>(path.join(pasDir, f))) knownPassageIds.add(p.id);
    }
  }

  // 3. Load asogwa DB for deterministic recovery
  const asogwaDbPath = await ensureAsogwaDb(options.asogwaDb ?? "");
  const asogwaRows = new Map<number, AsogwaRow>();
  const asogwaPassages = new Map<number, string>();
  if (asogwaDbPath) {
    const db = new DatabaseSync(asogwaDbPath, { readOnly: true });
    try {
      for (const r of db.prepare("SELECT id, question_id, ref_id, question, option_a, option_b, option_c, option_d, option_e, photo, editor_images FROM questions").all() as unknown as AsogwaRow[]) {
        asogwaRows.set(r.question_id || r.id, r);
      }
      for (const r of db.prepare("SELECT id, content FROM question_ref").all() as unknown as Array<{ id: number; content: string }>) {
        const cleaned = cleanHtmlFragmentToMd(String(r.content ?? ""));
        if (cleaned.length >= 20) asogwaPassages.set(Number(r.id), cleaned);
      }
      console.log(`[FillGaps] Loaded asogwa DB: ${asogwaRows.size} questions, ${asogwaPassages.size} passages.`);
    } finally {
      db.close();
    }
  }

  const triedDiagrams = new Set<string>();
  try {
    for (const id of JSON.parse(await fs.readFile(TRIED_DIAGRAMS_PATH, "utf8"))) triedDiagrams.add(id);
  } catch { /* no ledger yet */ }

  // 4. Collect Nigeria-scoped gaps
  const candidates: GapCandidate[] = [];
  const qDir = path.resolve("vault/questions");
  const questionFiles = (await fs.readdir(qDir)).filter((x) => x.endsWith(".jsonl")).sort();
  for (const f of questionFiles) {
    for await (const q of streamJsonl<CanonicalQuestionRecord>(path.join(qDir, f))) {
      const bodies = examBodiesByQ.get(q.id);
      if (!bodies || bodies.size === 0 || [...bodies].some((b) => !NIGERIAN_EXAM_BODIES.has(b))) {
        stats.skippedMixedOrForeign++;
        continue;
      }
      stats.scopedNigerianQuestions++;
      const status = classifyQuestionCapture(q, knownPassageIds);
      if (status === "capture_verified") continue;
      stats.originalGaps[status]++;
      candidates.push({
        q,
        status,
        asogwaSourceIds: asogwaIdsByQ.get(q.id) ?? [],
        schoolngrSourceIds: schoolngrIdsByQ.get(q.id) ?? [],
      });
    }
  }
  console.log(`[FillGaps] Nigeria-scoped: ${stats.scopedNigerianQuestions.toLocaleString()} questions, ${candidates.length.toLocaleString()} capture gaps.`, stats.originalGaps);

  // 5. Deterministic repair & recovery
  const repairedQuestions = new Map<string, CanonicalQuestionRecord>();
  const quarantined = new Map<string, QuarantineEntry>();
  const pendingPassages = new Map<string, PassageRecord>();
  const pendingDiagramIds = new Set<string>();
  const asogwaDiagramTargets: Array<{ q: CanonicalQuestionRecord; urls: string[] }> = [];
  const schoolngrTargets: Array<{ q: CanonicalQuestionRecord; detailUrl: string }> = [];
  const seenPassageHashes = new Set<string>();

  const getAsogwaRow = (c: GapCandidate): AsogwaRow | null => {
    for (const sid of c.asogwaSourceIds) {
      const num = Number(sid.split(":").pop());
      const row = asogwaRows.get(num);
      if (row) return row;
    }
    return null;
  };

  for (const c of candidates) {
    let q = c.q;
    let status = c.status;
    const asogwaRow = getAsogwaRow(c);

    // 5a. OCR artifact repair
    if (status === "ocr_corrupted") {
      const fixed = applyOcrRepair(q);
      if (fixed.stemMd !== q.stemMd || JSON.stringify(fixed.options) !== JSON.stringify(q.options)) {
        if (classifyQuestionCapture(fixed, knownPassageIds) === "capture_verified") {
          q = fixed;
          status = "capture_verified";
          repairedQuestions.set(q.id, q);
          stats.repairedOcr++;
          continue;
        }
      }
    }

    // 5b. asogwa passage link
    if (status === "missing_passage" && asogwaRow && asogwaRow.ref_id > 0) {
      const body = asogwaPassages.get(asogwaRow.ref_id);
      if (body) {
        const hash = crypto.createHash("sha256").update(body.trim()).digest("hex").slice(0, 24);
        knownPassageIds.add(hash);
        const pas: PassageRecord = {
          id: `pas_${hash}`,
          subjectCode: q.subjectCode,
          passageType: "comprehension",
          title: null,
          bodyMd: body.trim(),
          contentHash: hash,
          createdAt: new Date().toISOString(),
        };
        q = { ...q, passageId: pas.id };
        if (!pendingPassages.has(pas.id) && !seenPassageHashes.has(hash)) {
          pendingPassages.set(pas.id, pas);
          seenPassageHashes.add(hash);
        }
        if (classifyQuestionCapture(q, knownPassageIds) === "capture_verified") {
          repairedQuestions.set(q.id, q);
          stats.recoveredPassages++;
          continue;
        }
      }
    }

    // 5c. asogwa option recovery
    if (status === "incomplete_options" && asogwaRow) {
      const fields: Array<[string, string]> = [
        ["A", asogwaRow.option_a], ["B", asogwaRow.option_b],
        ["C", asogwaRow.option_c], ["D", asogwaRow.option_d], ["E", asogwaRow.option_e],
      ];
      const options = fields
        .map(([key, val]) => ({ key, textMd: cleanHtmlFragmentToMd(String(val ?? "")) }))
        .filter((o) => o.textMd.trim().length > 0);
      const distinct = new Set(options.map((o) => o.textMd.replace(/\s+/g, " ").trim()));
      if (options.length >= 4 && distinct.size >= 4) {
        q = { ...q, options };
        if (classifyQuestionCapture(q, knownPassageIds) === "capture_verified") {
          repairedQuestions.set(q.id, q);
          stats.recoveredOptions++;
          continue;
        }
      }
    }

    // 5d. asogwa diagram URL candidates
    if (status === "missing_diagram" && asogwaRow) {
      const urls = resolvePhotoUrls(asogwaRow.photo, asogwaRow.editor_images, asogwaRow.question);
      if (urls.length > 0) {
        asogwaDiagramTargets.push({ q, urls });
        pendingDiagramIds.add(q.id);
      }
    }

    // 5e. SchoolNGR detail-page diagram candidates
    if (status === "missing_diagram" && !triedDiagrams.has(q.id)) {
      for (const sid of c.schoolngrSourceIds) {
        const detailUrl = buildSchoolNgrDetailUrl(sid);
        if (detailUrl) {
          schoolngrTargets.push({ q, detailUrl });
          pendingDiagramIds.add(q.id);
          break;
        }
      }
    }

    // Candidate for recovery-by-diagram if any, else quarantine now
    if (!pendingDiagramIds.has(q.id)) {
      quarantined.set(q.id, {
        quarantinedAt: new Date().toISOString(),
        reason: status,
        question: q,
        appearances: appearancesByQ.get(q.id) ?? [],
      });
    }
  }

  // 6. Download deterministic diagram candidates (skip in dry-run)
  const ua = USER_AGENT_POOL[Math.floor(Date.now() / 60_000) % USER_AGENT_POOL.length];
  const limit = pLimit(8);
  const recoveredDiagramIds = new Set<string>();

  if (!dryRun) {
    await Promise.all(
      asogwaDiagramTargets.map((t) =>
        limit(async () => {
          const assets = await downloadUniqueDiagrams(t.urls, t.q.subjectCode, t.q.id, 4);
          if (assets.length === 0) return;
          const q = { ...t.q, assets };
          if (classifyQuestionCapture(q, knownPassageIds) === "capture_verified") {
            repairedQuestions.set(q.id, q);
            recoveredDiagramIds.add(q.id);
            stats.recoveredAsogwaDiagrams++;
          }
        })
      )
    );

    await Promise.all(
      schoolngrTargets.slice(0, options.maxSchoolNgr ?? 200).map((t) =>
        limit(async () => {
          const urls = await fetchSchoolNgrDetailDiagrams(t.detailUrl, ua);
          triedDiagrams.add(t.q.id);
          if (urls.length === 0) return;
          const assets = await downloadUniqueDiagrams(urls, t.q.subjectCode, t.q.id, 4);
          if (assets.length === 0) return;
          const q = { ...t.q, assets };
          if (classifyQuestionCapture(q, knownPassageIds) === "capture_verified") {
            repairedQuestions.set(q.id, q);
            recoveredDiagramIds.add(q.id);
            stats.recoveredSchoolNgrDiagrams++;
          }
        })
      )
    );
  }

  // 7. Final quarantine set = all gaps minus those repaired/recovered
  const finalQuarantine = new Map<string, QuarantineEntry>();
  for (const c of candidates) {
    if (repairedQuestions.has(c.q.id)) continue;
    finalQuarantine.set(c.q.id, quarantined.get(c.q.id) ?? {
      quarantinedAt: new Date().toISOString(),
      reason: c.status,
      question: c.q,
      appearances: appearancesByQ.get(c.q.id) ?? [],
    });
  }
  stats.quarantined = finalQuarantine.size;

  // Anything that wasn't repaired is quarantined and removed from the active vault,
  // so post-cleanup vault gaps are zero and capture_verified = scoped - quarantined.
  stats.remainingGaps.capture_verified = stats.scopedNigerianQuestions - stats.quarantined;
  for (const entry of finalQuarantine.values()) {
    const reason = entry.reason as keyof typeof stats.quarantinedByReason;
    if (reason in stats.quarantinedByReason) stats.quarantinedByReason[reason]++;
  }

  console.log("[FillGaps] Planned outcome:", {
    repairedOcr: stats.repairedOcr,
    recoveredPassages: stats.recoveredPassages,
    recoveredOptions: stats.recoveredOptions,
    recoveredAsogwaDiagrams: stats.recoveredAsogwaDiagrams,
    recoveredSchoolNgrDiagrams: stats.recoveredSchoolNgrDiagrams,
    quarantined: stats.quarantined,
    quarantinedByReason: stats.quarantinedByReason,
    remainingGaps: stats.remainingGaps,
  });

  if (dryRun) return stats;

  // 8. Rewrite questions / appearances / fingerprints (Nigeria-only IDs)
  const qReplacements = new Map<string, string>();
  const fpReplacements = new Map<string, string>();
  for (const q of repairedQuestions.values()) {
    const line = JSON.stringify(q);
    qReplacements.set(q.id, line);
    const fp = buildFingerprint(q.id, q.stemMd, q.options, q.verifiedAnswer ?? "");
    fpReplacements.set(q.id, JSON.stringify(fp));
  }
  const quarantineIds = new Set(finalQuarantine.keys());

  let totalRemoved = 0;
  for (const f of questionFiles) {
    const r = await rewriteJsonlExcludingAndUpdating(path.join(qDir, f), quarantineIds, qReplacements);
    totalRemoved += r.removed;
  }
  for (const f of (await fs.readdir(appDir)).filter((x) => x.endsWith(".jsonl")).sort()) {
    const r = await rewriteJsonlExcludingAndUpdating(path.join(appDir, f), quarantineIds, new Map());
    totalRemoved += r.removed;
  }
  const fpDir = path.resolve("vault/fingerprints");
  for (const f of (await fs.readdir(fpDir)).filter((x) => x.endsWith(".jsonl")).sort()) {
    const r = await rewriteJsonlExcludingAndUpdating(path.join(fpDir, f), quarantineIds, fpReplacements);
    totalRemoved += r.removed;
  }
  console.log(`[FillGaps] Removed ${totalRemoved.toLocaleString()} quarantined rows across questions/appearances/fingerprints.`);

  // 9. Append new passages + new diagram assets, patch SQL batches in place
  const appendedPassages: PassageRecord[] = [];
  if (pendingPassages.size > 0) {
    const alreadyInShards = new Set<string>();
    for (const f of (await fs.readdir(pasDir)).filter((x) => x.endsWith(".jsonl"))) {
      for await (const p of streamJsonl<PassageRecord>(path.join(pasDir, f))) alreadyInShards.add(p.id);
    }
    const bySubj = new Map<string, PassageRecord[]>();
    for (const p of pendingPassages.values()) {
      if (alreadyInShards.has(p.id)) continue;
      appendedPassages.push(p);
      const arr = bySubj.get(p.subjectCode) ?? [];
      arr.push(p);
      bySubj.set(p.subjectCode, arr);
    }
    for (const [subj, recs] of bySubj) {
      if (recs.length > 0) await appendShardedJsonlBatch("passages", subj, recs);
    }
  }
  const newAssets: AssetRecord[] = [];
  for (const q of repairedQuestions.values()) {
    for (const a of q.assets ?? []) {
      if (!fsSync.existsSync(path.resolve(a.repoPath))) continue;
      newAssets.push(a);
    }
  }
  const quarantineAppearanceIds = new Set<string>();
  for (const entry of finalQuarantine.values()) {
    for (const a of entry.appearances) quarantineAppearanceIds.add(a.id);
  }
  const sqlPatch = await patchSqlBatchesForGapClosure({
    quarantineQuestionIds: quarantineIds,
    quarantineAppearanceIds,
    repairedQuestions: [...repairedQuestions.values()],
    newPassages: appendedPassages,
    newAssets,
  });
  // Persist diagram backfill attempt ledger so future runs don't re-hit dead URLs.
  if (schoolngrTargets.length > 0) {
    await fs.writeFile(TRIED_DIAGRAMS_PATH, JSON.stringify([...triedDiagrams].sort(), null, 2) + "\n", "utf8");
  }
  const sqlBatches = sqlPatch.filesChanged;
  console.log(
    `[FillGaps] SQL patched: ${sqlPatch.filesChanged} batch files edited (${sqlPatch.removedLines} rows removed, ${sqlPatch.replacedLines} rows replaced), sidecar=${sqlPatch.sidecarBatch ?? "none"}.`
  );

  // 10. Append quarantine ledger (append-only; skip already recorded IDs)
  const alreadyQuarantined = new Set<string>();
  if (fsSync.existsSync(QUARANTINE_PATH)) {
    for await (const line of streamJsonl<QuarantineEntry>(QUARANTINE_PATH)) alreadyQuarantined.add(line.question.id);
  }
  const newEntries = [...finalQuarantine.values()].filter((e) => !alreadyQuarantined.has(e.question.id));
  await fs.mkdir(path.dirname(QUARANTINE_PATH), { recursive: true });
  await fs.appendFile(QUARANTINE_PATH, newEntries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

  // 11. Refresh audit + telemetry + Nigeria-only audit report
  const { runCaptureAudit } = await import("./audit-capture.js");
  const audit = await runCaptureAudit();
  await buildAndWritePublicTelemetry("healthy", "fill-capture-gaps");
  await writeNigeriaAuditReport(stats, audit);

  console.log(`[FillGaps] Complete: repaired=${repairedQuestions.size}, quarantined=${newEntries.length}, sqlBatches=${sqlBatches}.`);
  return stats;
}

async function writeNigeriaAuditReport(
  stats: Awaited<ReturnType<typeof fillNigeriaCaptureGaps>>,
  globalAudit: { auditedAt: string; captureVerified: number; totalCanonicalQuestions: number }
) {
  const md = `# 🔎 Nigeria Exam Vault Capture Audit (JAMB · WAEC · NECO · POST-UTME · BECE)

* **Audited At:** \`${globalAudit.auditedAt}\`
* **Scope:** Canonical questions whose appearances are exclusively Nigerian exam bodies. Foreign/international datasets and mixed Nigerian+foreign clones are excluded and untouched.
* **Policy:** Zero-AI deterministic repair + quarantine of unrecoverable items; no fabricated diagrams, passages, or options.

## Nigeria-Scoped Totals
| Metric | Count |
| :--- | ---: |
| **Nigeria-Only Canonical Questions (before gap closure)** | **${stats.scopedNigerianQuestions.toLocaleString()}** |
| **Capture Verified (active vault after closure)** | **${stats.remainingGaps.capture_verified.toLocaleString()}** |
| **Remaining OCR Corrupted** | ${stats.remainingGaps.ocr_corrupted.toLocaleString()} |
| **Remaining Incomplete Options** | ${stats.remainingGaps.incomplete_options.toLocaleString()} |
| **Remaining Missing Diagram** | ${stats.remainingGaps.missing_diagram.toLocaleString()} |
| **Remaining Missing Passage** | ${stats.remainingGaps.missing_passage.toLocaleString()} |

## Gap-Closure Actions
| Action | Count |
| :--- | ---: |
| Original Nigeria-scoped gaps found | **${(stats.originalGaps.ocr_corrupted + stats.originalGaps.incomplete_options + stats.originalGaps.missing_diagram + stats.originalGaps.missing_passage).toLocaleString()}** |
| OCR artifacts repaired (LaTeX macros, naira mojibake, bracket typos) | ${stats.repairedOcr.toLocaleString()} |
| Passages recovered from asogwa \`question_ref\` | ${stats.recoveredPassages.toLocaleString()} |
| Options recovered from asogwa SQLite | ${stats.recoveredOptions.toLocaleString()} |
| Diagrams recovered from asogwa \`photo\`/\`editor_images\` | ${stats.recoveredAsogwaDiagrams.toLocaleString()} |
| Diagrams recovered from SchoolNGR detail pages | ${stats.recoveredSchoolNgrDiagrams.toLocaleString()} |
| Unrecoverable questions quarantined (\`vault/ledger/capture-quarantine.jsonl\`) | ${stats.quarantined.toLocaleString()} |
| — OCR corrupted | ${stats.quarantinedByReason.ocr_corrupted.toLocaleString()} |
| — Incomplete options | ${stats.quarantinedByReason.incomplete_options.toLocaleString()} |
| — Missing diagram | ${stats.quarantinedByReason.missing_diagram.toLocaleString()} |
| — Missing passage | ${stats.quarantinedByReason.missing_passage.toLocaleString()} |

> Quarantine is append-only: each entry in \`vault/ledger/capture-quarantine.jsonl\` holds the full original canonical question plus its appearance records so nothing is lost, and no diagrams/passages/options were fabricated.
`;
  await fs.writeFile(path.resolve("VAULT_AUDIT_NIGERIA.md"), md, "utf8");
  await fs.writeFile(
    path.resolve("docs/capture-audit-nigeria.json"),
    JSON.stringify({ auditedAt: globalAudit.auditedAt, examBodies: [...NIGERIAN_EXAM_BODIES], ...stats }, null, 2) + "\n",
    "utf8"
  );
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve("scripts/fill-capture-gaps.ts");
if (isMainModule) {
  const args = parseArgs();
  fillNigeriaCaptureGaps(args)
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("[FillGaps] Failed:", err);
      process.exit(1);
    });
}
