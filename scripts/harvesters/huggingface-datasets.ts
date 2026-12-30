import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RawHarvestedQuestion } from "../lib/types.js";
import { cleanHtmlFragmentToMd, normalizeExamBody } from "../lib/normalize.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

const HF_ASOGWA_DB_URL =
  "https://huggingface.co/datasets/asogwa001/nigerian-national-exams-pq/resolve/main/questions_1.db";
const HF_ASOGWA_CURSOR_KEY = "hf:asogwa001:nigerian-national-exams-pq:v1";
const MYSCHOOL_CLASSROOM_IMG_BASE = "https://myschool.ng/storage/classroom/";

const MYSCHOOL_CAT_ID_TO_SUBJECT: Record<number, string> = {
  1: "MTH",
  2: "ENG",
  3: "CHM",
  4: "PHY",
  5: "BIO",
  6: "GEO",
  7: "LIT",
  8: "ECO",
  9: "COM",
  10: "ACC",
  11: "GOV",
  12: "CRS",
  14: "AGR",
  16: "IRS",
  17: "HIS",
  22: "ART",
  23: "MUS",
  24: "FRE",
  25: "AGR", // Animal Husbandry
  26: "COM", // Insurance
  27: "CIV",
  28: "FUR_MTH",
  29: "YOR",
  30: "IGB",
  31: "ARB",
  32: "HMG", // Home Economics
  33: "HAU",
  34: "ACC", // Book Keeping
  36: "DPR",
  37: "FDN", // Catering Craft Practice
  38: "CSC",
  39: "MKT",
  40: "PHE",
  41: "COM", // Office Practice
  42: "TDR",
  43: "FDN", // Food and Nutrition
  44: "HMG", // Home Management
};

interface SqliteQuestionRow {
  id: number;
  question_id: number;
  cat_id: number;
  ref_id: number;
  exam_body: string;
  exam_year: number;
  question: string;
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  option_e: string;
  correct_answer: string;
  photo: string;
  explanation: string;
  type: string;
  editor_images: string;
}

function extractInlineImgUrls(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) {
    const src = (m[1] ?? "").trim();
    if (!src || src.startsWith("data:") || /avatar|logo|banner|icon|spacer/i.test(src)) continue;
    if (src.startsWith("http://") || src.startsWith("https://")) {
      out.push(src);
    } else if (src.startsWith("/")) {
      out.push(`https://myschool.ng${src}`);
    }
  }
  return out;
}

export function resolvePhotoUrls(photo: string, editorImages: string, questionHtml: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const add = (u: string) => {
    const trimmed = u.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    urls.push(trimmed);
  };

  for (const u of extractInlineImgUrls(questionHtml)) add(u);

  const cleanPhoto = (photo ?? "").trim();
  if (cleanPhoto && !cleanPhoto.startsWith("data:") && !/no_image_placeholder/i.test(cleanPhoto)) {
    if (/^https?:\/\//i.test(cleanPhoto)) {
      add(cleanPhoto);
    } else {
      add(`${MYSCHOOL_CLASSROOM_IMG_BASE}${encodeURIComponent(cleanPhoto)}`);
    }
  }

  const rawEd = (editorImages ?? "").trim();
  if (rawEd && rawEd.startsWith("[")) {
    try {
      const arr = JSON.parse(rawEd);
      if (Array.isArray(arr)) {
        for (const entry of arr) {
          if (typeof entry !== "string") continue;
          const s = entry.trim();
          if (!s || s.startsWith("data:")) continue;
          if (/^https?:\/\//i.test(s)) add(s);
        }
      }
    } catch {
      // ignore malformed JSON
    }
  }

  return urls;
}

const HF_ASOGWA_DB_URLS = [
  "https://huggingface.co/datasets/asogwa001/nigerian-national-exams-pq/resolve/main/questions_1.db",
  "https://hf-mirror.com/datasets/asogwa001/nigerian-national-exams-pq/resolve/main/questions_1.db",
];

async function ensureDbDownloaded(destPath: string): Promise<boolean> {
  try {
    const stat = await fsp.stat(destPath);
    if (stat.size > 40_000_000) return true;
  } catch {
    // not downloaded yet
  }

  for (const url of HF_ASOGWA_DB_URLS) {
    console.log(`[HuggingFace] Downloading asogwa001/nigerian-national-exams-pq SQLite DB from ${new URL(url).hostname}...`);
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36" },
        signal: AbortSignal.timeout(180_000),
      });
      if (!res.ok) {
        console.warn(`[HuggingFace] Download from ${new URL(url).hostname} failed: HTTP ${res.status}`);
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 1_000_000) {
        console.warn(`[HuggingFace] Unexpectedly small DB payload (${buf.length} bytes) from ${new URL(url).hostname}`);
        continue;
      }
      const tmpPath = `${destPath}.tmp`;
      await fsp.writeFile(tmpPath, buf);
      await fsp.rename(tmpPath, destPath);
      console.log(`[HuggingFace] Downloaded ${(buf.length / 1048576).toFixed(2)} MB to ${destPath}`);
      return true;
    } catch (err) {
      console.warn(`[HuggingFace] Download error from ${new URL(url).hostname}:`, err);
    }
  }
  return false;
}

export function mapAsogwaRowToRawQuestion(
  row: SqliteQuestionRow,
  passageMap: Map<number, string>
): RawHarvestedQuestion | null {
  const subjectCode = MYSCHOOL_CAT_ID_TO_SUBJECT[row.cat_id];
  if (!subjectCode) return null;

  const rawQuestionHtml = String(row.question ?? "");
  const stemMd = cleanHtmlFragmentToMd(rawQuestionHtml);
  if (stemMd.length < 6 || /\*{2,}\s*incomplete\b/i.test(stemMd)) return null;

  const optionFields: Array<[string, string]> = [
    ["A", row.option_a],
    ["B", row.option_b],
    ["C", row.option_c],
    ["D", row.option_d],
    ["E", row.option_e],
  ];
  const options: Array<{ key: string; textMd: string }> = [];
  for (const [key, rawVal] of optionFields) {
    const cleaned = cleanHtmlFragmentToMd(String(rawVal ?? ""));
    if (cleaned) options.push({ key, textMd: cleaned });
  }

  const rawType = String(row.type ?? "").trim().toLowerCase();
  let paperType: "OBJ" | "THEORY" | "PRACTICAL" = "OBJ";
  if (options.length >= 2) {
    paperType = "OBJ";
  } else if (rawType === "practical") {
    paperType = "PRACTICAL";
  } else if (rawType === "theory") {
    paperType = "THEORY";
  } else {
    // Objective question missing options — skip broken rows
    return null;
  }

  const rawAns = String(row.correct_answer ?? "").trim().toUpperCase();
  const answerKey = /^[A-E]$/.test(rawAns) ? rawAns : null;

  const rawExp = cleanHtmlFragmentToMd(String(row.explanation ?? ""));
  const explanationMd =
    rawExp && !/^no explanation available/i.test(rawExp) && rawExp.length >= 4 ? rawExp : null;

  const passageText = row.ref_id > 0 ? passageMap.get(row.ref_id) ?? null : null;
  const imageUrls = resolvePhotoUrls(row.photo, row.editor_images, rawQuestionHtml);
  const { examBody, institutionCode } = normalizeExamBody(String(row.exam_body ?? "jamb"));
  const examYear =
    Number.isFinite(row.exam_year) && row.exam_year >= 1970 && row.exam_year <= 2030 ? row.exam_year : 0;

  return {
    sourceId: `hf:asogwa:${subjectCode}:${row.question_id || row.id}`,
    sourceUrl: HF_ASOGWA_DB_URL,
    examBody,
    institutionCode,
    examYear,
    questionNumber: row.question_id || row.id,
    subjectCode,
    paperType,
    passageText,
    stemMd,
    options,
    answerKey,
    explanationMd,
    imageUrls,
  };
}

export async function harvestHuggingFaceDatasets(
  ingestor: VaultIngestor,
  options: {
    sliceSize?: number;
    maxSlicesThisRun?: number;
    deadlineEpochMs: number;
  }
) {
  const sliceSize = options.sliceSize ?? 3000;
  const maxSlicesThisRun = options.maxSlicesThisRun ?? 30;
  const cursors = await loadCursors();
  const existing = cursors.find((c) => c.cursorKey === HF_ASOGWA_CURSOR_KEY);

  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let hasMoreWork = false;

  if (existing?.status === "completed") {
    return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
  }

  const dbPath = path.join(os.tmpdir(), "hf-asogwa-questions_1.db");
  const ok = await ensureDbDownloaded(dbPath);
  if (!ok || !fs.existsSync(dbPath)) {
    return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork: false };
  }

  const sqliteMod = await import("node:sqlite");
  const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });

  try {
    // Load all comprehension passages once
    const passageMap = new Map<number, string>();
    const refRows = db.prepare("SELECT id, content FROM question_ref").all() as Array<{
      id: number;
      content: string;
    }>;
    for (const ref of refRows) {
      const cleaned = cleanHtmlFragmentToMd(String(ref.content ?? ""));
      if (cleaned.length >= 20) passageMap.set(Number(ref.id), cleaned);
    }

    const totalRow = db.prepare("SELECT COUNT(*) AS cnt FROM questions").get() as { cnt: number };
    const totalRows = Number(totalRow?.cnt ?? 0);

    let sliceIndex = Math.max(1, existing?.nextPage ?? 1);
    let cumulative = existing?.totalHarvested ?? 0;
    let slicesRun = 0;

    const stmt = db.prepare(
      `SELECT id, question_id, cat_id, ref_id, exam_body, exam_year, question,
              option_a, option_b, option_c, option_d, option_e,
              correct_answer, photo, explanation, type, editor_images
       FROM questions
       ORDER BY id ASC
       LIMIT ? OFFSET ?`
    );

    while (slicesRun < maxSlicesThisRun) {
      if (Date.now() >= options.deadlineEpochMs) {
        hasMoreWork = true;
        break;
      }

      const offset = (sliceIndex - 1) * sliceSize;
      if (offset >= totalRows) {
        await upsertCursor({
          cursorKey: HF_ASOGWA_CURSOR_KEY,
          source: "huggingface-datasets",
          subjectCode: "MULTI",
          examBody: "MULTI",
          nextPage: sliceIndex,
          totalHarvested: cumulative,
          status: "completed",
          updatedAt: new Date().toISOString(),
        });
        break;
      }

      const rows = stmt.all(sliceSize, offset) as unknown as SqliteQuestionRow[];
      if (rows.length === 0) {
        await upsertCursor({
          cursorKey: HF_ASOGWA_CURSOR_KEY,
          source: "huggingface-datasets",
          subjectCode: "MULTI",
          examBody: "MULTI",
          nextPage: sliceIndex,
          totalHarvested: cumulative,
          status: "completed",
          updatedAt: new Date().toISOString(),
        });
        break;
      }

      const batch: RawHarvestedQuestion[] = [];
      for (const r of rows) {
        const mapped = mapAsogwaRowToRawQuestion(r, passageMap);
        if (mapped) batch.push(mapped);
      }

      console.log(
        `[HuggingFace] Ingesting asogwa001 slice ${sliceIndex} (offset ${offset}/${totalRows}, ${batch.length} valid Qs)...`
      );
      const stats = await ingestor.ingestBatch(batch);
      fetched += batch.length;
      cumulative += batch.length;
      newCanonical += stats.newCanonical;
      clonesLinked += stats.clonesLinked;
      keyConflicts += stats.keyConflicts;
      slicesRun++;

      const nextOffset = sliceIndex * sliceSize;
      const done = nextOffset >= totalRows;
      await upsertCursor({
        cursorKey: HF_ASOGWA_CURSOR_KEY,
        source: "huggingface-datasets",
        subjectCode: "MULTI",
        examBody: "MULTI",
        nextPage: sliceIndex + 1,
        totalHarvested: cumulative,
        status: done ? "completed" : "active",
        updatedAt: new Date().toISOString(),
      });

      if (done) break;
      sliceIndex++;
    }

    if ((sliceIndex - 1) * sliceSize < totalRows && slicesRun >= maxSlicesThisRun) {
      hasMoreWork = true;
    }
  } finally {
    db.close();
  }

  return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
