import "dotenv/config";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import pLimit from "p-limit";
import { GoogleGenAI, Type } from "@google/genai";
import {
  AppearanceRecord,
  AssetRecord,
  CanonicalQuestionRecord,
  PassageRecord,
} from "./lib/types.js";
import {
  appendShardedJsonl,
  appendSqlStatements,
  appendSubjectVector,
  buildQuestionSqlBundle,
  cosineSimInt8,
  loadBookletLedger,
  loadSubjectVectors,
  quantizeToInt8,
  readAllJsonlInDir,
  upsertBookletLedger,
  VectorMetaRow,
} from "./lib/git-vault.js";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
const STEM_SUBJECTS = new Set(["MTH", "PHY", "CHM", "ACC", "ECO", "FUR_MTH"]);

async function embedQuestion768(text: string): Promise<Int8Array> {
  const res = await ai.models.embedContent({
    model: "gemini-embedding-001",
    contents: text,
    config: {
      taskType: "SEMANTIC_SIMILARITY",
      outputDimensionality: 768,
    },
  });
  return quantizeToInt8(res.embeddings![0].values!);
}

async function isTrueClone(
  candidateStem: string,
  candidateOptions: string,
  existingStem: string,
  existingOptions: string
): Promise<boolean> {
  const res = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: `Compare Question A and Question B. Return isExactClone=true ONLY if they test the exact same question with identical numerical values, polarity (NOT/EXCEPT), and equivalent answer choices. Changed numbers or flipped negations MUST return false.
Question A: ${candidateStem} | Options: ${candidateOptions}
Question B: ${existingStem} | Options: ${existingOptions}`,
    config: {
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: { isExactClone: { type: Type.BOOLEAN } },
        required: ["isExactClone"],
      },
      temperature: 0,
    },
  });
  return JSON.parse(res.text!).isExactClone === true;
}

async function solveAndExplainQuestion(
  subjectCode: string,
  stemMd: string,
  options: Array<{ key: string; textMd: string }>,
  passageBodyMd?: string
) {
  const useCodeExec = STEM_SUBJECTS.has(subjectCode);
  const prompt = `
Subject: ${subjectCode}
${passageBodyMd ? `Shared Passage:\n${passageBodyMd}\n` : ""}
Question:\n${stemMd}
Options:\n${options.map((o) => `${o.key}. ${o.textMd}`).join("\n")}

1. Solve independently step-by-step${useCodeExec ? " (write and execute Python to verify calculations, stoichiometry, or formulas)" : ""}.
2. Write an original, student-friendly step-by-step explanation using Markdown and KaTeX ($...$), noting why common distractor options fail.
3. Assign a normalized syllabus topic slug (e.g., "physics/mechanics/projectiles") and difficulty 1-3.
Return ONLY valid JSON at the very end: {"solverAnswer":"A","confidence":0.98,"syllabusTopicSlug":"...","difficulty":2,"explanationMd":"..."}`.trim();

  const res = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: prompt,
    config: useCodeExec
      ? { tools: [{ codeExecution: {} }], temperature: 0.1 }
      : {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              solverAnswer: { type: Type.STRING },
              confidence: { type: Type.NUMBER },
              syllabusTopicSlug: { type: Type.STRING },
              difficulty: { type: Type.INTEGER },
              explanationMd: { type: Type.STRING },
            },
            required: ["solverAnswer", "confidence", "syllabusTopicSlug", "difficulty", "explanationMd"],
          },
          temperature: 0.1,
        },
  });

  const raw = (res.text ?? "{}").trim().replace(/```json|```/g, "").trim();
  const jsonStart = raw.indexOf("{");
  const jsonEnd = raw.lastIndexOf("}");
  if (jsonStart === -1 || jsonEnd === -1) {
    return {
      solverAnswer: "",
      confidence: 0,
      syllabusTopicSlug: `${subjectCode.toLowerCase()}/general`,
      difficulty: 2,
      explanationMd: raw,
    };
  }
  return JSON.parse(raw.slice(jsonStart, jsonEnd + 1));
}

export interface DedupeStats {
  pagesAudited: number;
  newCanonical: number;
  clonesLinked: number;
  quarantined: number;
  completedAllExtracted: boolean;
}

export async function processExtractedBooklet(
  bookId: string,
  deadlineEpochMs: number
): Promise<DedupeStats> {
  const dir = path.resolve("vault/checkpoints", bookId);
  if (!fsSync.existsSync(dir)) {
    return { pagesAudited: 0, newCanonical: 0, clonesLinked: 0, quarantined: 0, completedAllExtracted: true };
  }

  const files = (await fs.readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) {
    return { pagesAudited: 0, newCanonical: 0, clonesLinked: 0, quarantined: 0, completedAllExtracted: true };
  }

  const ledger = await loadBookletLedger();
  const bookletEntry = ledger.find((b) => b.bookId === bookId);
  const startAfterPage = bookletEntry?.pagesAudited ?? 0;

  const backOfBookKeys = new Map<string, string>();
  const pages: any[] = [];
  for (const f of files) {
    const p = JSON.parse(await fs.readFile(path.join(dir, f), "utf8"));
    pages.push(p);
    for (const k of p.answerKeyTableOnPage ?? []) {
      backOfBookKeys.set(`${k.examYear}:${k.questionNumber}`, String(k.answerKey).trim().toUpperCase());
    }
  }

  const subjectCode = pages[0]?.manifest?.subjectCode;
  if (!subjectCode) {
    return { pagesAudited: 0, newCanonical: 0, clonesLinked: 0, quarantined: 0, completedAllExtracted: true };
  }

  // Load sharded Git vector index + existing passage hashes into memory
  const shards = await loadSubjectVectors(subjectCode);
  const memVectors: Array<{ vec: Int8Array; offset: number; meta: VectorMetaRow }> = [];
  for (const s of shards) {
    for (let i = 0; i < s.metas.length; i++) {
      memVectors.push({ vec: s.bytes, offset: i * 768, meta: s.metas[i] });
    }
  }

  const existingPassages = await readAllJsonlInDir<PassageRecord>("passages", subjectCode);
  const knownPassageHashes = new Set(existingPassages.map((p) => p.contentHash));

  const existingAppearances = await readAllJsonlInDir<AppearanceRecord>("appearances", subjectCode);
  const knownAppearanceKeys = new Set(
    existingAppearances.map(
      (a) => `${a.examBody}:${a.examVariant}:${a.institutionCode}:${a.facultyCode}:${a.examYear}:${a.questionNumber}`
    )
  );

  // Serialize writes while parallelizing Gemini calls
  const limit = pLimit(4);
  let writeLock = Promise.resolve();
  function enqueueWrite(task: () => Promise<void>) {
    writeLock = writeLock.then(task);
    return writeLock;
  }

  let pagesAudited = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let quarantined = 0;
  let hitDeadline = false;

  const rollingPassageMap = new Map<string, PassageRecord>();

  for (const page of pages) {
    const { manifest, pageNum } = page;

    for (const pas of page.passagesOnPage ?? []) {
      const hash = crypto.createHash("sha256").update(String(pas.bodyMd).trim()).digest("hex").slice(0, 24);
      const pasRecord: PassageRecord = {
        id: `pas_${hash}`,
        subjectCode,
        passageType: pas.passageType,
        title: pas.title ?? null,
        bodyMd: pas.bodyMd,
        contentHash: hash,
        createdAt: new Date().toISOString(),
      };
      rollingPassageMap.set(pas.tempPassageKey, pasRecord);

      if (!knownPassageHashes.has(hash)) {
        knownPassageHashes.add(hash);
        await appendShardedJsonl("passages", subjectCode, pasRecord);
      }
    }

    if (pageNum <= startAfterPage) continue;
    if (Date.now() >= deadlineEpochMs) {
      console.log(`[Budget] Pausing verification before p.${pageNum} so Git commit completes cleanly.`);
      hitDeadline = true;
      break;
    }

    await Promise.all(
      (page.questions ?? []).map((q: any) =>
        limit(async () => {
          const optionsJson = JSON.stringify(q.options ?? []);
          const printedKey =
            (q.printedAnswer ?? backOfBookKeys.get(`${q.examYear}:${q.questionNumber}`) ?? "")
              .trim()
              .toUpperCase() || null;

          const qVec = await embedQuestion768(`${q.stemMd}\n${optionsJson}`);

          let matchedCanonicalId: string | null = null;
          for (const item of memVectors) {
            const sim = cosineSimInt8(qVec, item.vec, item.offset);
            if (sim >= 0.92) {
              const confirmed = await isTrueClone(q.stemMd, optionsJson, item.meta.stemMd, item.meta.optionsJson);
              if (confirmed) {
                matchedCanonicalId = item.meta.id;
                clonesLinked++;
                break;
              }
            }
          }

          let createdRecord: CanonicalQuestionRecord | undefined;
          const linkedPassage = q.linkedTempPassageKey
            ? rollingPassageMap.get(q.linkedTempPassageKey)
            : undefined;

          if (!matchedCanonicalId) {
            const canonicalId = `q_${subjectCode.toLowerCase()}_${crypto.randomUUID().slice(0, 12)}`;
            const solved = await solveAndExplainQuestion(
              subjectCode,
              q.stemMd,
              q.options ?? [],
              linkedPassage?.bodyMd
            );

            const solverKey = String(solved.solverAnswer ?? "").trim().toUpperCase();
            const keyStatus: CanonicalQuestionRecord["keyStatus"] =
              q.paperType !== "OBJ"
                ? "verified"
                : !printedKey
                  ? (solved.confidence ?? 0) >= 0.9 && solverKey
                    ? "verified"
                    : "unverified"
                  : printedKey === solverKey
                    ? "verified"
                    : "conflict_quarantined";

            if (keyStatus === "conflict_quarantined") quarantined++;
            newCanonical++;

            const assets: AssetRecord[] = (q.croppedAssets ?? []).map((a: any) => ({
              id: `ast_${crypto.randomUUID().slice(0, 12)}`,
              canonicalQuestionId: canonicalId,
              placement: a.placement,
              repoPath: a.repoPath,
              width: a.width,
              height: a.height,
              altText: a.altText,
            }));

            createdRecord = {
              id: canonicalId,
              subjectCode,
              paperType: q.paperType,
              passageId: linkedPassage?.id ?? null,
              sectionInstruction: q.sectionInstruction ?? null,
              stemMd: q.stemMd,
              options: q.options ?? [],
              verifiedAnswer: solverKey || printedKey || "",
              printedAnswer: printedKey,
              explanationMd: solved.explanationMd,
              syllabusTopicSlug: solved.syllabusTopicSlug,
              difficulty: solved.difficulty ?? 2,
              keyStatus,
              sourceKind: "historical",
              assets,
              createdAt: new Date().toISOString(),
            };

            matchedCanonicalId = canonicalId;
          }

          const appKey = `${manifest.defaultExamBody}:${manifest.defaultVariant}:${manifest.institutionCode ?? ""}:${manifest.facultyCode ?? ""}:${q.examYear || 0}:${q.questionNumber || 0}`;

          await enqueueWrite(async () => {
            let appearanceRecord: AppearanceRecord | undefined;
            if (!knownAppearanceKeys.has(appKey)) {
              knownAppearanceKeys.add(appKey);
              appearanceRecord = {
                id: `app_${crypto.randomUUID().slice(0, 12)}`,
                canonicalQuestionId: matchedCanonicalId!,
                subjectCode,
                examBody: manifest.defaultExamBody,
                examVariant: manifest.defaultVariant,
                institutionCode: manifest.institutionCode ?? "",
                facultyCode: manifest.facultyCode ?? "",
                examYear: q.examYear || 0,
                questionNumber: q.questionNumber || 0,
                printedAnswer: printedKey,
              };
              await appendShardedJsonl("appearances", subjectCode, appearanceRecord);
            }

            if (createdRecord) {
              const targetSubDir =
                createdRecord.keyStatus === "conflict_quarantined" ? "quarantine" : "questions";
              await appendShardedJsonl(targetSubDir, subjectCode, createdRecord);

              const meta: VectorMetaRow = {
                id: createdRecord.id,
                stemMd: createdRecord.stemMd,
                optionsJson,
              };
              await appendSubjectVector(subjectCode, qVec, meta);
              memVectors.push({ vec: qVec, offset: 0, meta });

              const sqlStmts = buildQuestionSqlBundle(createdRecord, linkedPassage, appearanceRecord);
              await appendSqlStatements(sqlStmts);
            } else if (appearanceRecord) {
              const sqlLit = (v: unknown) =>
                v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`;
              await appendSqlStatements([
                `INSERT OR IGNORE INTO question_appearances (id, canonical_question_id, exam_body, exam_variant, institution_code, faculty_code, exam_year, question_number, printed_answer) VALUES (${sqlLit(appearanceRecord.id)}, ${sqlLit(appearanceRecord.canonicalQuestionId)}, ${sqlLit(appearanceRecord.examBody)}, ${sqlLit(appearanceRecord.examVariant)}, ${sqlLit(appearanceRecord.institutionCode)}, ${sqlLit(appearanceRecord.facultyCode)}, ${sqlLit(appearanceRecord.examYear)}, ${sqlLit(appearanceRecord.questionNumber)}, ${sqlLit(appearanceRecord.printedAnswer)});`,
              ]);
            }
          });
        })
      )
    );

    pagesAudited++;
    if (bookletEntry) {
      bookletEntry.pagesAudited = pageNum;
      bookletEntry.updatedAt = new Date().toISOString();
      await upsertBookletLedger(bookletEntry);
    }
  }

  return {
    pagesAudited,
    newCanonical,
    clonesLinked,
    quarantined,
    completedAllExtracted: !hitDeadline,
  };
}
