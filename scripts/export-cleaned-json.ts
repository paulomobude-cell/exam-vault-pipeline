import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { AppearanceRecord, CanonicalQuestionRecord, PassageRecord } from "./lib/types.js";

const BATCH_SIZE = 2000;

async function readJsonl<T>(filePath: string): Promise<T[]> {
  if (!fsSync.existsSync(filePath)) return [];
  const raw = await fs.readFile(filePath, "utf8");
  const out: T[] = [];
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (t) out.push(JSON.parse(t) as T);
  }
  return out;
}

export interface CleanedQuestionExport {
  id: string;
  subjectCode: string;
  paperType: "OBJ" | "THEORY" | "PRACTICAL";
  stemMd: string;
  options: Array<{ key: string; textMd: string }>;
  passageId: string | null;
  sectionInstruction: string | null;
  assets: Array<{
    id: string;
    placement: string;
    repoPath: string;
    width: number;
    height: number;
    altText: string;
  }>;
  syllabusTopicSlug: string;
  difficulty: number;
  appearances: Array<{
    examBody: string;
    examYear: number;
    questionNumber: number;
    institutionCode: string;
    sourceId: string;
  }>;
  verifiedAnswer: string;
  explanationMd: string;
}

/**
 * Exports the entire cleaned, capture-verified vault into frozen, self-contained JSON batches
 * under `cleaned-export/` (completely isolated from `vault/` so future harvester runs never mutate it).
 */
export async function exportCleanedJsonBatches() {
  const outRoot = path.resolve("cleaned-export");
  const batchDir = path.join(outRoot, "batches");
  await fs.mkdir(batchDir, { recursive: true });

  // Clean old batch files before regenerating
  for (const f of await fs.readdir(batchDir)) {
    if (f.endsWith(".json")) {
      await fs.unlink(path.join(batchDir, f)).catch(() => {});
    }
  }

  // 1. Export all shared passages into cleaned-export/passages.json
  const pasDir = path.resolve("vault/passages");
  const passagesById: Record<string, PassageRecord> = {};
  if (fsSync.existsSync(pasDir)) {
    for (const f of (await fs.readdir(pasDir)).filter((x) => x.endsWith(".jsonl")).sort()) {
      for (const p of await readJsonl<PassageRecord>(path.join(pasDir, f))) {
        passagesById[p.id] = p;
      }
    }
  }
  await fs.writeFile(
    path.join(outRoot, "passages.json"),
    JSON.stringify(passagesById, null, 2) + "\n",
    "utf8"
  );

  // 2. Export per-subject JSON batches (2,000 questions per file) with embedded appearances
  const qDir = path.resolve("vault/questions");
  const appDir = path.resolve("vault/appearances");
  const files = (await fs.readdir(qDir)).filter((f) => f.endsWith(".jsonl")).sort();

  let totalQuestions = 0;
  let totalObj = 0;
  let totalTheory = 0;
  let totalAppearances = 0;
  let totalWithAssets = 0;
  let totalWithPassage = 0;
  let totalBatchFiles = 0;

  const subjectSummary: Array<{
    subjectCode: string;
    questions: number;
    obj: number;
    theory: number;
    appearances: number;
    batchFiles: string[];
  }> = [];

  for (const file of files) {
    const subj = file.replace(/-\d{3}\.jsonl$/, "");
    const questions = await readJsonl<CanonicalQuestionRecord>(path.join(qDir, file));
    const appearances = await readJsonl<AppearanceRecord>(path.join(appDir, file));

    const appsByQ = new Map<string, AppearanceRecord[]>();
    for (const a of appearances) {
      const list = appsByQ.get(a.canonicalQuestionId) ?? [];
      list.push(a);
      appsByQ.set(a.canonicalQuestionId, list);
    }

    const exported: CleanedQuestionExport[] = questions.map((q) => {
      const qApps = appsByQ.get(q.id) ?? [];
      if (q.paperType === "OBJ") totalObj++;
      else totalTheory++;
      if ((q.assets ?? []).length > 0) totalWithAssets++;
      if (q.passageId) totalWithPassage++;

      return {
        id: q.id,
        subjectCode: q.subjectCode,
        paperType: q.paperType,
        stemMd: q.stemMd,
        options: q.options,
        passageId: q.passageId ?? null,
        sectionInstruction: q.sectionInstruction ?? null,
        assets: (q.assets ?? []).map((a) => ({
          id: a.id,
          placement: a.placement,
          repoPath: a.repoPath,
          width: a.width,
          height: a.height,
          altText: a.altText,
        })),
        syllabusTopicSlug: q.syllabusTopicSlug,
        difficulty: q.difficulty,
        appearances: qApps.map((a) => ({
          examBody: a.examBody,
          examYear: a.examYear,
          questionNumber: a.questionNumber,
          institutionCode: a.institutionCode ?? "",
          sourceId: a.sourceId,
        })),
        verifiedAnswer: q.verifiedAnswer ?? "",
        explanationMd: q.explanationMd ?? "",
      };
    });

    const batchFiles: string[] = [];
    const numBatches = Math.ceil(exported.length / BATCH_SIZE);
    for (let i = 0; i < numBatches; i++) {
      const slice = exported.slice(i * BATCH_SIZE, (i + 1) * BATCH_SIZE);
      const batchName = `${subj}-batch-${String(i + 1).padStart(3, "0")}.json`;
      const relPath = `batches/${batchName}`;
      await fs.writeFile(
        path.join(batchDir, batchName),
        JSON.stringify(slice) + "\n",
        "utf8"
      );
      batchFiles.push(relPath);
      totalBatchFiles++;
    }

    totalQuestions += exported.length;
    totalAppearances += appearances.length;
    subjectSummary.push({
      subjectCode: subj,
      questions: exported.length,
      obj: exported.filter((q) => q.paperType === "OBJ").length,
      theory: exported.filter((q) => q.paperType !== "OBJ").length,
      appearances: appearances.length,
      batchFiles,
    });
  }

  const manifest = {
    schemaVersion: "1.0.0",
    exportedAt: new Date().toISOString(),
    isolatedFromHarvester: true,
    batchSizeLimit: BATCH_SIZE,
    totals: {
      questions: totalQuestions,
      objQuestions: totalObj,
      theoryQuestions: totalTheory,
      appearances: totalAppearances,
      passages: Object.keys(passagesById).length,
      questionsWithDiagrams: totalWithAssets,
      questionsWithPassages: totalWithPassage,
      batchFiles: totalBatchFiles,
    },
    passagesFile: "passages.json",
    subjects: subjectSummary.sort((a, b) => b.questions - a.questions),
  };

  await fs.writeFile(
    path.join(outRoot, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8"
  );

  const readme = `# Cleaned & Frozen Exam Vault JSON Export

This directory is a **frozen, harvester-isolated snapshot** of the cleaned, deduplicated, and enriched past questions. Automated GitHub Actions harvester runs write only to \`vault/\` and will **not** modify files here.

## Contents
- [\`manifest.json\`](./manifest.json) — Master index with totals and per-subject batch file paths.
- [\`passages.json\`](./passages.json) — Lookup map of all **${Object.keys(passagesById).length.toLocaleString()}** shared reading passages keyed by \`passageId\`.
- \`batches/{SUBJECT}-batch-{NNN}.json\` — **${totalBatchFiles}** JSON batch files (up to ${BATCH_SIZE.toLocaleString()} questions per file), totaling **${totalQuestions.toLocaleString()}** unique, 100% capture-verified questions (**${totalObj.toLocaleString()}** OBJ with 4–5 complete options + **${totalTheory.toLocaleString()}** THEORY) and **${totalAppearances.toLocaleString()}** embedded exam appearances.

## Record Schema
Each item in \`batches/*.json\` is self-contained:
\`\`\`json
{
  "id": "q_eng_...",
  "subjectCode": "ENG",
  "paperType": "OBJ",
  "stemMd": "...",
  "options": [{ "key": "A", "textMd": "..." }],
  "passageId": "pas_... or null",
  "sectionInstruction": null,
  "assets": [{ "id": "ast_...", "placement": "stem", "repoPath": "vault/assets/...", "width": 400, "height": 300, "altText": "..." }],
  "syllabusTopicSlug": "eng/lexis-structure",
  "difficulty": 2,
  "appearances": [{ "examBody": "JAMB", "examYear": 2018, "questionNumber": 14, "institutionCode": "", "sourceId": "..." }],
  "verifiedAnswer": "B",
  "explanationMd": ""
}
\`\`\`

To regenerate this export intentionally after future cleaning runs:
\`\`\`bash
npm run export-cleaned
\`\`\`
`;

  await fs.writeFile(path.join(outRoot, "README.md"), readme, "utf8");

  console.log(
    `[ExportCleaned] Exported ${totalQuestions.toLocaleString()} questions (${totalAppearances.toLocaleString()} appearances, ${Object.keys(passagesById).length} passages) into ${totalBatchFiles} JSON batch files under cleaned-export/.`
  );
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve("scripts/export-cleaned-json.ts");
if (isMainModule) {
  exportCleanedJsonBatches().catch((err) => {
    console.error("[ExportCleaned] Failed:", err);
    process.exit(1);
  });
}
