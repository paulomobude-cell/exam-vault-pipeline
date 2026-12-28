import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import {
  AppearanceRecord,
  CanonicalQuestionRecord,
  PassageRecord,
} from "./lib/types.js";
import { QuestionFingerprint } from "./lib/dedupe.js";
import { VALID_SENIOR_SUBJECT_CODES } from "./lib/normalize.js";
import { loadCursors, saveCursors } from "./lib/git-vault.js";
import { loadRuntimeConfigSync } from "./lib/http.js";
import { buildAndWritePublicTelemetry } from "./3-build-telemetry.js";

export const TARGET_CLEAN_REVISION = "3.4.0-rila-purged";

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

async function rebuildSqlBatchesFromSanitizedVault(): Promise<number> {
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

  // 1. Passages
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

  // 2. Canonical Questions & Assets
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

  // 3. Appearances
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
  purgedAppearances: number;
  purgedQuestions: number;
  purgedFingerprints: number;
  purgedCursors: number;
  sqlBatchesRebuilt: number;
}> {
  const cfg = loadRuntimeConfigSync();
  if (!options.force && cfg.cleanRevision === TARGET_CLEAN_REVISION) {
    return {
      ran: false,
      purgedAppearances: 0,
      purgedQuestions: 0,
      purgedFingerprints: 0,
      purgedCursors: 0,
      sqlBatchesRebuilt: 0,
    };
  }

  // Remove leftover v1 booklets.json if present locally
  await fs.unlink(path.resolve("vault/ledger/booklets.json")).catch(() => {});

  let purgedAppearances = 0;
  let purgedQuestions = 0;
  let purgedFingerprints = 0;

  const validCanonicalIds = new Set<string>();

  // 1. Sanitize appearances & collect referenced canonical question IDs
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
        if (banned || !validSubj) return false;
        validCanonicalIds.add(a.canonicalQuestionId);
        return true;
      });

      if (kept.length !== rows.length) {
        purgedAppearances += rows.length - kept.length;
        await writeJsonlOrDeleteIfEmpty(full, kept);
      }
    }
  }

  // 2. Sanitize canonical questions (drops all 881 synthetic Rila-only questions & invalid subject shards)
  const qDir = path.resolve("vault/questions");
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

      const kept = rows.filter((q) => validCanonicalIds.has(q.id));
      if (kept.length !== rows.length) {
        purgedQuestions += rows.length - kept.length;
        await writeJsonlOrDeleteIfEmpty(full, kept);
      }
    }
  }

  // 3. Sanitize SimHash fingerprints to match surviving canonical questions 1-to-1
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

  // 4. Remove retired Rila / NigerianScholars cursor entries
  const cursors = await loadCursors();
  const keptCursors = cursors.filter(
    (c) =>
      !c.cursorKey.startsWith("gh-tree:Rila-JAMB-CBT") &&
      !c.cursorKey.startsWith("nigerianscholars:") &&
      (c.source as string) !== "nigerian-scholars"
  );
  const purgedCursors = cursors.length - keptCursors.length;
  if (purgedCursors > 0) {
    await saveCursors(keptCursors);
  }

  // 5. Rebuild clean SQL batches from scratch so zero deleted JSS/CLA/CRO/Rila rows remain
  const sqlBatchesRebuilt = await rebuildSqlBatchesFromSanitizedVault();

  // 6. Stamp runtime-config.json so subsequent routine ticks skip full SQL rebuilds
  cfg.cleanRevision = TARGET_CLEAN_REVISION;
  cfg.updatedAt = new Date().toISOString();
  cfg.lastTuningAction = `Sanitized vault (${TARGET_CLEAN_REVISION}): -${purgedQuestions} synthetic Rila Qs, -${purgedAppearances} appearances, rebuilt ${sqlBatchesRebuilt} clean SQL batches.`;
  const cfgPath = path.resolve("vault/ledger/runtime-config.json");
  await fs.mkdir(path.dirname(cfgPath), { recursive: true });
  await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");

  if (options.updateTelemetry) {
    await buildAndWritePublicTelemetry("healthy", "clean-vault");
  }

  console.log(
    `[CleanVault] Complete (${TARGET_CLEAN_REVISION}): purged ${purgedQuestions} canonical Qs, ${purgedAppearances} appearances, ${purgedFingerprints} fingerprints, ${purgedCursors} cursors; rebuilt ${sqlBatchesRebuilt} clean SQL batch files.`
  );

  return {
    ran: true,
    purgedAppearances,
    purgedQuestions,
    purgedFingerprints,
    purgedCursors,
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
