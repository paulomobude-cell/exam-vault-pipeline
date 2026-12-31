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

export const TARGET_CLEAN_REVISION = "3.8.1-ngq-clean";

const BANNED_SOURCE_PREFIXES = [
  "gh-tree:Rila-JAMB-CBT:",
  "nigerianscholars:",
  "gh-search:hanzif1/HM-RAG:",
];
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
export function questionQualityFailureReason(q: CanonicalQuestionRecord): string | null {
  const stem = (q.stemMd ?? "").trim();
  if (stem.length < 6) return "short_stem";
  if (/\*{2,}\s*incomplete\b/i.test(stem)) return "incomplete_ocr";
  // Placeholder-only stems such as "*-73-*" (the real question was a shared
  // passage we never captured) are not answerable standalone.
  if (/^\*-\s*\d+\s*-\*$/.test(stem)) return "placeholder_stem";

  const nonEmptyOpts = (q.options ?? []).filter((o) => (o.textMd ?? "").trim().length > 0);
  const ans = (q.verifiedAnswer ?? "").trim().toUpperCase();
  const hasMcqLetterKey = /^[A-E]$/.test(ans);

  if (q.paperType === "OBJ" && nonEmptyOpts.length < 2) return "obj_without_choices";
  if (hasMcqLetterKey && nonEmptyOpts.length < 2) return "mcq_key_without_choices";
  if (hasMcqLetterKey && !nonEmptyOpts.some((o) => o.key.trim().toUpperCase() === ans)) {
    return "key_not_in_choices";
  }
  return null;
}

export function isQuestionQualityValid(q: CanonicalQuestionRecord): boolean {
  if (questionQualityFailureReason(q)) return false;
  q.options = (q.options ?? []).filter((o) => (o.textMd ?? "").trim().length > 0);
  return true;
}

/**
 * Safety rail for destructive cleaning. A sudden drop in question counts is
 * almost never "a pile of junk": the last time this fired it was 6.5k valid
 * JAMB questions whose choices lived in a singular `option: {a,b,c,d}` object
 * the importer never read. Never accept a mass purge without auditing the
 * affected sources first; see AGENTS.md ("Mass-purge guard").
 */
export const MAX_UNATTENDED_PURGE_QUESTIONS = 250;

interface PurgePreflight {
  totalQuestions: number;
  invalidQuestions: number;
  invalidAppearances: number;
  byReason: Record<string, number>;
  topSources: Array<{ prefix: string; appearances: number }>;
  sample: Array<{ id: string; reason: string; stem: string; options: number; answer: string }>;
}

async function preflightQualityAudit(): Promise<PurgePreflight> {
  const invalid = new Map<string, { reason: string; question: CanonicalQuestionRecord }>();
  let totalQuestions = 0;
  const qDir = path.resolve("vault/questions");
  if (fsSync.existsSync(qDir)) {
    for (const file of (await fs.readdir(qDir)).filter((f) => f.endsWith(".jsonl")).sort()) {
      const subj = extractShardSubject(file);
      if (!VALID_SENIOR_SUBJECT_CODES.has(subj)) continue;
      for (const q of await readJsonlFile<CanonicalQuestionRecord>(path.join(qDir, file))) {
        totalQuestions++;
        const reason = questionQualityFailureReason(q);
        if (reason) invalid.set(q.id, { reason, question: q });
      }
    }
  }
  const byReason: Record<string, number> = {};
  const bySource: Record<string, number> = {};
  const invalidWithAppearance = new Set<string>();
  let invalidAppearances = 0;
  const appDir = path.resolve("vault/appearances");
  if (fsSync.existsSync(appDir) && invalid.size > 0) {
    for (const file of (await fs.readdir(appDir)).filter((f) => f.endsWith(".jsonl")).sort()) {
      const subj = extractShardSubject(file);
      if (!VALID_SENIOR_SUBJECT_CODES.has(subj)) continue;
      for (const a of await readJsonlFile<AppearanceRecord>(path.join(appDir, file))) {
        const hit = invalid.get(a.canonicalQuestionId);
        if (!hit) continue;
        invalidAppearances++;
        invalidWithAppearance.add(a.canonicalQuestionId);
        byReason[hit.reason] = (byReason[hit.reason] ?? 0) + 1;
        const parts = (a.sourceId ?? "unknown").split(":");
        const prefix = parts.slice(0, 2).join(":");
        bySource[prefix] = (bySource[prefix] ?? 0) + 1;
      }
    }
  }
  const topSources = Object.entries(bySource)
    .sort((x, y) => y[1] - x[1])
    .slice(0, 12)
    .map(([prefix, appearances]) => ({ prefix, appearances }));
  const sample = Array.from(invalidWithAppearance)
    .slice(0, 10)
    .map((id) => {
      const hit = invalid.get(id)!;
      return {
        id,
        reason: hit.reason,
        stem: (hit.question.stemMd ?? "").slice(0, 140),
        options: (hit.question.options ?? []).filter((o) => (o.textMd ?? "").trim()).length,
        answer: hit.question.verifiedAnswer ?? "",
      };
    });
  return {
    totalQuestions,
    invalidQuestions: invalidWithAppearance.size,
    invalidAppearances,
    byReason,
    topSources,
    sample,
  };
}

/**
 * Deterministic cleanup of authoring artefacts in the new Nigerian question-bank
 * sources (ng-qbanks). Never changes the meaning of a question or invents an
 * answer — it only removes duplicated answer lines, Word line-break "rn"
 * remnants and skolra's "From the novel; ****" placeholder header.
 */
function cleanNgqArtifactText(value: string): string {
  let t = value;
  if (/^\s*(?:Answer|Correct\s+answer)\s*:/i.test(t)) {
    t = t.replace(/^\s*(?:Answer|Correct\s+answer)\s*:\s*[A-E](?:\b|[\.\)])[\.\)\-:]?\s*/i, "");
  }
  t = t.replace(/\s+rn(?=[A-Z])/g, " ");
  return t.trim();
}

export function normalizeNgqQuestion(q: CanonicalQuestionRecord): boolean {
  let changed = false;
  if (q.explanationMd) {
    const cleaned = cleanNgqArtifactText(q.explanationMd);
    if (cleaned !== q.explanationMd) {
      q.explanationMd = cleaned;
      changed = true;
    }
  }
  if (q.stemMd) {
    let s = q.stemMd;
    if (/^\s*From the novel;\s*\*+\s*/i.test(s)) {
      s = s.replace(/^\s*From the novel;\s*\*+\s*/i, "");
      s = s.replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n");
    }
    s = cleanNgqArtifactText(s);
    if (s !== q.stemMd) {
      q.stemMd = s;
      changed = true;
    }
  }
  const cleanedOptions = (q.options ?? []).map((o) => {
    const textMd = cleanNgqArtifactText(o.textMd ?? "");
    if (textMd !== o.textMd) changed = true;
    return textMd === o.textMd ? o : { ...o, textMd };
  });
  if (changed) q.options = cleanedOptions;
  return changed;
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

export async function ensureVaultSanitized(options: { force?: boolean; updateTelemetry?: boolean; allowLargePurge?: boolean } = {}): Promise<{
  ran: boolean;
  reroutedBioToPhy: number;
  purgedAppearances: number;
  purgedQuestions: number;
  purgedFingerprints: number;
  diagramsLinked: number;
  sqlBatchesRebuilt: number;
  ngqQuestionsCleaned: number;
  ngqAnswersBackfilled: number;
  refreshedFingerprints: number;
  massPurgeBlocked: boolean;
  massPurgeAlert?: PurgePreflight;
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
      ngqQuestionsCleaned: 0,
      ngqAnswersBackfilled: 0,
      refreshedFingerprints: 0,
      massPurgeBlocked: false,
    };
  }

  // 0. MASS-PURGE GUARD: refuse to silently delete a large share of the vault.
  // If the cleaning would remove more than MAX_UNATTENDED_PURGE_QUESTIONS
  // questions, stop before touching any file, dump a per-source/per-reason
  // audit to vault/ledger/clean-purge-alert.json and return without cleaning.
  // Never assume the dropped questions are junk: re-check the importer/parser
  // for the sources listed in the alert, fix it and re-harvest first.
  // Deliberate re-runs after an audit can opt out with --allow-large-purge
  // or CLEAN_ALLOW_LARGE_PURGE=1.
  const allowLargePurge = options.allowLargePurge === true || process.env.CLEAN_ALLOW_LARGE_PURGE === "1";
  if (!allowLargePurge) {
    const preflight = await preflightQualityAudit();
    if (preflight.invalidQuestions > MAX_UNATTENDED_PURGE_QUESTIONS) {
      const alertPath = path.resolve("vault/ledger/clean-purge-alert.json");
      await fs.mkdir(path.dirname(alertPath), { recursive: true });
      await fs.writeFile(
        alertPath,
        JSON.stringify(
          {
            detectedAt: new Date().toISOString(),
            revision: TARGET_CLEAN_REVISION,
            threshold: MAX_UNATTENDED_PURGE_QUESTIONS,
            message:
              "Mass-purge guard: cleaning would drop more questions than allowed unattended. Audit the listed sources/reasons, verify whether an importer/parser bug emptied options or keys, fix and re-harvest before retrying.",
            ...preflight,
          },
          null,
          2
        ) + "\n",
        "utf8"
      );
      console.warn(
        `[CleanVault] MASS-PURGE GUARD: blocked cleaning that would drop ${preflight.invalidQuestions} questions / ${preflight.invalidAppearances} appearances. ` +
          `Reasons: ${JSON.stringify(preflight.byReason)}. Top sources: ${JSON.stringify(preflight.topSources.slice(0, 6))}. ` +
          `Audit vault/ledger/clean-purge-alert.json, re-check the parser for those sources, re-harvest, then retry (CLEAN_ALLOW_LARGE_PURGE=1 only after the audit).`
      );
      return {
        ran: false,
        reroutedBioToPhy: 0,
        purgedAppearances: 0,
        purgedQuestions: 0,
        purgedFingerprints: 0,
        diagramsLinked: 0,
        sqlBatchesRebuilt: 0,
        ngqQuestionsCleaned: 0,
        ngqAnswersBackfilled: 0,
        refreshedFingerprints: 0,
        massPurgeBlocked: true,
        massPurgeAlert: preflight,
      };
    }
  }
  await fs.unlink(path.resolve("vault/ledger/clean-purge-alert.json")).catch(() => {});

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

  // 3. Filter appearances against banned prefixes AND qualityPassingIds.
  // Also remember which canonicals are referenced by the new Nigerian question
  // banks (ngq:*) and the answer keys they printed, so we can clean artefacts
  // and backfill keys that earlier dedupe matches left empty.
  const validCanonicalIds = new Set<string>();
  const ngqCanonicalIds = new Set<string>();
  const ngqPrintedAnswers = new Map<string, Set<string>>();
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
        if ((a.sourceId ?? "").startsWith("ngq:")) {
          ngqCanonicalIds.add(a.canonicalQuestionId);
          const printed = (a.printedAnswer ?? "").trim().toUpperCase();
          if (printed) {
            let set = ngqPrintedAnswers.get(a.canonicalQuestionId);
            if (!set) {
              set = new Set<string>();
              ngqPrintedAnswers.set(a.canonicalQuestionId, set);
            }
            set.add(printed);
          }
        }
        return true;
      });

      if (kept.length !== rows.length) {
        purgedAppearances += rows.length - kept.length;
        await writeJsonlOrDeleteIfEmpty(full, kept);
      }
    }
  }

  const answerBackfill = new Map<string, string>();
  for (const [cid, set] of ngqPrintedAnswers) {
    if (set.size !== 1) continue;
    const only = Array.from(set)[0];
    if (/^[A-E]$/.test(only)) answerBackfill.set(cid, only);
  }

  // 4. Write sanitized canonical questions (+ clean ngq artefacts, backfill keys)
  let ngqQuestionsCleaned = 0;
  let ngqAnswersBackfilled = 0;
  const changedQuestionById = new Map<string, CanonicalQuestionRecord>();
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

      const kept: CanonicalQuestionRecord[] = [];
      let modifiedInFile = 0;
      for (const q of rows) {
        if (!isQuestionQualityValid(q) || !validCanonicalIds.has(q.id)) continue;
        let modified = false;
        if (ngqCanonicalIds.has(q.id) && normalizeNgqQuestion(q)) {
          modified = true;
          ngqQuestionsCleaned++;
        }
        if (!(q.verifiedAnswer ?? "").trim() && answerBackfill.has(q.id)) {
          q.verifiedAnswer = answerBackfill.get(q.id)!;
          q.keyStatus = "verified";
          modified = true;
          ngqAnswersBackfilled++;
        }
        if (modified) {
          modifiedInFile++;
          changedQuestionById.set(q.id, q);
        }
        kept.push(q);
      }
      if (kept.length !== rows.length) {
        purgedQuestions += rows.length - kept.length;
      }
      if (kept.length !== rows.length || modifiedInFile > 0) {
        await writeJsonlOrDeleteIfEmpty(full, kept);
      }
    }
  }

  // 5. Sync SimHash fingerprints 1-to-1 with surviving canonical questions and
  // refresh fingerprints for any cleaned/backfilled canonical record.
  let refreshedFingerprints = 0;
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

      const kept: QuestionFingerprint[] = [];
      let modifiedInFile = 0;
      for (const fp of rows) {
        if (!validCanonicalIds.has(fp.canonicalId)) continue;
        const q = changedQuestionById.get(fp.canonicalId);
        if (q) {
          const fresh = buildFingerprint(fp.canonicalId, q.stemMd, q.options, q.verifiedAnswer ?? "");
          if (
            fresh.exactHash !== fp.exactHash ||
            fresh.simhashHex !== fp.simhashHex ||
            fresh.answerKey !== fp.answerKey ||
            fresh.numericSig !== fp.numericSig
          ) {
            kept.push(fresh);
            modifiedInFile++;
            refreshedFingerprints++;
            continue;
          }
        }
        kept.push(fp);
      }
      if (kept.length !== rows.length) {
        purgedFingerprints += rows.length - kept.length;
      }
      if (kept.length !== rows.length || modifiedInFile > 0) {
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

  // 7. Deterministically link sam-oye Biology & Geography diagrams as WebP assets before rebuilding SQL batches
  const diagStats = await linkSamOyeDiagrams({ maxWallClockMs: 110_000 });

  // 8. Rebuild clean 5 MB SQL batch files with updated PHY/BIO shards, purged blank-option Qs, and new question_assets
  const sqlBatchesRebuilt = await rebuildSqlBatchesFromSanitizedVault();

  cfg.cleanRevision = TARGET_CLEAN_REVISION;
  cfg.updatedAt = new Date().toISOString();
  cfg.lastTuningAction = `Sanitized ${TARGET_CLEAN_REVISION} (${rerouteStats.movedAppearances} BIO->PHY rerouted, -${purgedQuestions} invalid Qs, ${ngqQuestionsCleaned} ngq Qs cleaned, ${ngqAnswersBackfilled} answer keys backfilled, ${refreshedFingerprints} fingerprints refreshed, +${diagStats.questionsLinked} WebP diagrams linked, ${sqlBatchesRebuilt} SQL batches rebuilt).`;
  const cfgPath = path.resolve("vault/ledger/runtime-config.json");
  await fs.mkdir(path.dirname(cfgPath), { recursive: true });
  await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");

  if (options.updateTelemetry) {
    await buildAndWritePublicTelemetry("healthy", "clean-vault");
  }

  console.log(
    `[CleanVault] Complete (${TARGET_CLEAN_REVISION}): rerouted ${rerouteStats.movedAppearances} BIO->PHY, purged ${purgedQuestions} broken Qs / ${purgedAppearances} appearances, cleaned ${ngqQuestionsCleaned} ngq Qs, backfilled ${ngqAnswersBackfilled} answer keys, refreshed ${refreshedFingerprints} fingerprints, linked ${diagStats.questionsLinked} WebP diagrams, rebuilt ${sqlBatchesRebuilt} SQL batches.`
  );

  return {
    ran: true,
    reroutedBioToPhy: rerouteStats.movedAppearances,
    purgedAppearances,
    purgedQuestions,
    purgedFingerprints,
    diagramsLinked: diagStats.questionsLinked,
    sqlBatchesRebuilt,
    ngqQuestionsCleaned,
    ngqAnswersBackfilled,
    refreshedFingerprints,
    massPurgeBlocked: false,
  };
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve("scripts/clean-vault.ts");
if (isMainModule) {
  const force = process.argv.includes("--force");
  const allowLargePurge = process.argv.includes("--allow-large-purge");
  ensureVaultSanitized({ force, updateTelemetry: true, allowLargePurge }).catch((err) => {
    console.error("[CleanVault] Failed:", err);
    process.exit(1);
  });
}
