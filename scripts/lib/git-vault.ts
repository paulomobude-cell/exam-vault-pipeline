import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import {
  AppearanceRecord,
  BookletLedgerEntry,
  CanonicalQuestionRecord,
  PassageRecord,
  RunHistoryEntry,
} from "./types.js";

// Keep every Git file strictly under 45 MB (less than half of GitHub's 100 MB per-file hard limit)
const MAX_JSONL_SHARD_BYTES = 45 * 1024 * 1024;
const VECTOR_DIM = 768;
const MAX_VECTORS_PER_SHARD = 45_000; // 45,000 * 768 bytes = 34.5 MB per .bin shard

async function ensureDir(dir: string) {
  await fs.mkdir(dir, { recursive: true });
}

/**
 * Appends a JSON object as a single NDJSON line into sharded files:
 * e.g., vault/questions/PHY-001.jsonl -> rolls to PHY-002.jsonl at 45 MB.
 */
export async function appendShardedJsonl(subDir: string, prefix: string, record: unknown): Promise<string> {
  const dir = path.resolve("vault", subDir);
  await ensureDir(dir);

  const existing = (await fs.readdir(dir))
    .filter((f) => f.startsWith(`${prefix}-`) && f.endsWith(".jsonl"))
    .sort();

  let targetFile = existing.length > 0 ? path.join(dir, existing[existing.length - 1]) : path.join(dir, `${prefix}-001.jsonl`);

  if (fsSync.existsSync(targetFile)) {
    const stat = await fs.stat(targetFile);
    if (stat.size >= MAX_JSONL_SHARD_BYTES) {
      const nextNum = existing.length + 1;
      targetFile = path.join(dir, `${prefix}-${String(nextNum).padStart(3, "0")}.jsonl`);
    }
  }

  await fs.appendFile(targetFile, JSON.stringify(record) + "\n", "utf8");
  return targetFile;
}

export async function readAllJsonlInDir<T>(subDir: string, prefixFilter?: string): Promise<T[]> {
  const dir = path.resolve("vault", subDir);
  if (!fsSync.existsSync(dir)) return [];
  const files = (await fs.readdir(dir))
    .filter((f) => f.endsWith(".jsonl") && (!prefixFilter || f.startsWith(`${prefixFilter}-`)))
    .sort();

  const out: T[] = [];
  for (const file of files) {
    const raw = await fs.readFile(path.join(dir, file), "utf8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      out.push(JSON.parse(trimmed) as T);
    }
  }
  return out;
}

/**
 * Quantizes L2-normalized float32 embeddings (-1..1) into signed Int8 (-127..127).
 * Shrinks storage 4x (768 bytes per question) with >0.999 cosine rank correlation,
 * allowing 350,000+ vectors to live directly inside Git shards under 270 MB total.
 */
export function quantizeToInt8(vec: number[]): Int8Array {
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) + 1e-12;

  const out = new Int8Array(VECTOR_DIM);
  for (let i = 0; i < VECTOR_DIM; i++) {
    const v = (vec[i] ?? 0) / norm;
    out[i] = Math.max(-127, Math.min(127, Math.round(v * 127)));
  }
  return out;
}

export function cosineSimInt8(a: Int8Array, b: Int8Array, bOffset = 0): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < VECTOR_DIM; i++) {
    const av = a[i];
    const bv = b[bOffset + i];
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB) + 1e-12);
}

export interface VectorMetaRow {
  id: string;
  stemMd: string;
  optionsJson: string;
}

export interface LoadedSubjectVectorShard {
  shardName: string;
  bytes: Int8Array;
  metas: VectorMetaRow[];
}

export async function loadSubjectVectors(subjectCode: string): Promise<LoadedSubjectVectorShard[]> {
  const dir = path.resolve("vault/vectors");
  if (!fsSync.existsSync(dir)) return [];

  const binFiles = (await fs.readdir(dir))
    .filter((f) => f.startsWith(`${subjectCode}-`) && f.endsWith(".bin"))
    .sort();

  const shards: LoadedSubjectVectorShard[] = [];
  for (const binFile of binFiles) {
    const shardBase = binFile.replace(/\.bin$/, "");
    const metaPath = path.join(dir, `${shardBase}.meta.jsonl`);
    if (!fsSync.existsSync(metaPath)) continue;

    const buf = await fs.readFile(path.join(dir, binFile));
    const bytes = new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const metaRaw = await fs.readFile(metaPath, "utf8");
    const metas = metaRaw
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l) as VectorMetaRow);

    shards.push({ shardName: shardBase, bytes, metas });
  }
  return shards;
}

export async function appendSubjectVector(
  subjectCode: string,
  quantized: Int8Array,
  meta: VectorMetaRow
): Promise<void> {
  const dir = path.resolve("vault/vectors");
  await ensureDir(dir);

  const existing = (await fs.readdir(dir))
    .filter((f) => f.startsWith(`${subjectCode}-`) && f.endsWith(".bin"))
    .sort();

  let shardBase = existing.length > 0 ? existing[existing.length - 1].replace(/\.bin$/, "") : `${subjectCode}-001`;
  let binPath = path.join(dir, `${shardBase}.bin`);

  if (fsSync.existsSync(binPath)) {
    const stat = await fs.stat(binPath);
    if (stat.size >= MAX_VECTORS_PER_SHARD * VECTOR_DIM) {
      const nextIdx = existing.length + 1;
      shardBase = `${subjectCode}-${String(nextIdx).padStart(3, "0")}`;
      binPath = path.join(dir, `${shardBase}.bin`);
    }
  }

  const metaPath = path.join(dir, `${shardBase}.meta.jsonl`);
  await fs.appendFile(binPath, Buffer.from(quantized.buffer, quantized.byteOffset, quantized.byteLength));
  await fs.appendFile(metaPath, JSON.stringify(meta) + "\n", "utf8");
}

function sqlLit(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "number") return Number.isFinite(val) ? String(val) : "NULL";
  return `'${String(val).replace(/'/g, "''")}'`;
}

/**
 * Appends portable idempotent SQL statements directly into sharded vault/sql-batches/batch-XXXX.sql files.
 */
export async function appendSqlStatements(statements: string[]): Promise<void> {
  if (statements.length === 0) return;
  const dir = path.resolve("vault/sql-batches");
  await ensureDir(dir);

  const existing = (await fs.readdir(dir))
    .filter((f) => f.startsWith("batch-") && f.endsWith(".sql"))
    .sort();

  let target = existing.length > 0 ? path.join(dir, existing[existing.length - 1]) : path.join(dir, "batch-0001.sql");

  if (fsSync.existsSync(target)) {
    const stat = await fs.stat(target);
    // Roll SQL batch files at 5 MB each so they can be executed anywhere without timeouts
    if (stat.size >= 5 * 1024 * 1024) {
      const nextNum = existing.length + 1;
      target = path.join(dir, `batch-${String(nextNum).padStart(4, "0")}.sql`);
    }
  }

  await fs.appendFile(target, statements.join("\n") + "\n", "utf8");
}

export function buildQuestionSqlBundle(
  q: CanonicalQuestionRecord,
  passage?: PassageRecord,
  appearance?: AppearanceRecord
): string[] {
  const stmts: string[] = [];
  if (passage) {
    stmts.push(
      `INSERT OR IGNORE INTO passages (id, subject_code, passage_type, title, body_md, content_hash, created_at) VALUES (${sqlLit(passage.id)}, ${sqlLit(passage.subjectCode)}, ${sqlLit(passage.passageType)}, ${sqlLit(passage.title)}, ${sqlLit(passage.bodyMd)}, ${sqlLit(passage.contentHash)}, ${sqlLit(passage.createdAt)});`
    );
  }
  if (q.keyStatus === "verified") {
    stmts.push(
      `INSERT OR IGNORE INTO canonical_questions (id, subject_code, paper_type, passage_id, section_instruction, stem_md, options_json, verified_answer, explanation_md, syllabus_topic_slug, difficulty, key_status, source_kind, created_at) VALUES (${sqlLit(q.id)}, ${sqlLit(q.subjectCode)}, ${sqlLit(q.paperType)}, ${sqlLit(q.passageId)}, ${sqlLit(q.sectionInstruction)}, ${sqlLit(q.stemMd)}, ${sqlLit(JSON.stringify(q.options))}, ${sqlLit(q.verifiedAnswer)}, ${sqlLit(q.explanationMd)}, ${sqlLit(q.syllabusTopicSlug)}, ${sqlLit(q.difficulty)}, ${sqlLit(q.keyStatus)}, ${sqlLit(q.sourceKind)}, ${sqlLit(q.createdAt)});`
    );
    for (const a of q.assets) {
      stmts.push(
        `INSERT OR IGNORE INTO question_assets (id, canonical_question_id, placement, repo_path, width, height, alt_text) VALUES (${sqlLit(a.id)}, ${sqlLit(a.canonicalQuestionId)}, ${sqlLit(a.placement)}, ${sqlLit(a.repoPath)}, ${sqlLit(a.width)}, ${sqlLit(a.height)}, ${sqlLit(a.altText)});`
      );
    }
  }
  if (appearance) {
    stmts.push(
      `INSERT OR IGNORE INTO question_appearances (id, canonical_question_id, exam_body, exam_variant, institution_code, faculty_code, exam_year, question_number, printed_answer) VALUES (${sqlLit(appearance.id)}, ${sqlLit(appearance.canonicalQuestionId)}, ${sqlLit(appearance.examBody)}, ${sqlLit(appearance.examVariant)}, ${sqlLit(appearance.institutionCode)}, ${sqlLit(appearance.facultyCode)}, ${sqlLit(appearance.examYear)}, ${sqlLit(appearance.questionNumber)}, ${sqlLit(appearance.printedAnswer)});`
    );
  }
  return stmts;
}

const BOOKLETS_LEDGER = path.resolve("vault/ledger/booklets.json");
const RUNS_LEDGER = path.resolve("vault/ledger/runs.json");

export async function loadBookletLedger(): Promise<BookletLedgerEntry[]> {
  try {
    return JSON.parse(await fs.readFile(BOOKLETS_LEDGER, "utf8"));
  } catch {
    return [];
  }
}

export async function upsertBookletLedger(entry: BookletLedgerEntry): Promise<void> {
  await ensureDir(path.dirname(BOOKLETS_LEDGER));
  const list = await loadBookletLedger();
  const idx = list.findIndex((b) => b.bookId === entry.bookId);
  if (idx >= 0) list[idx] = entry;
  else list.unshift(entry);
  await fs.writeFile(BOOKLETS_LEDGER, JSON.stringify(list, null, 2) + "\n", "utf8");
}

export async function loadRunHistory(): Promise<RunHistoryEntry[]> {
  try {
    return JSON.parse(await fs.readFile(RUNS_LEDGER, "utf8"));
  } catch {
    return [];
  }
}

export async function appendRunHistory(run: RunHistoryEntry): Promise<void> {
  await ensureDir(path.dirname(RUNS_LEDGER));
  const list = await loadRunHistory();
  const filtered = list.filter((r) => r.runId !== run.runId);
  filtered.unshift(run);
  await fs.writeFile(RUNS_LEDGER, JSON.stringify(filtered.slice(0, 100), null, 2) + "\n", "utf8");
}
