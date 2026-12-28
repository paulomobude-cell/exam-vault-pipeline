import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { pdf } from "pdf-to-img";
import sharp from "sharp";
import { GoogleGenAI, Type, Schema } from "@google/genai";
import { BookManifest, BookletLedgerEntry, ExtractionResult } from "./lib/types.js";
import { loadBookletLedger, upsertBookletLedger } from "./lib/git-vault.js";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });

const pageExtractionSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    detectedExamYear: { type: Type.INTEGER, nullable: true },
    detectedPaperType: { type: Type.STRING, enum: ["OBJ", "THEORY", "PRACTICAL"] },
    activeSectionInstruction: { type: Type.STRING, nullable: true },
    passagesOnPage: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          tempPassageKey: { type: Type.STRING },
          isContinuationFromPrevPage: { type: Type.BOOLEAN },
          passageType: { type: Type.STRING, enum: ["comprehension", "cloze", "poem", "data_table"] },
          title: { type: Type.STRING, nullable: true },
          bodyMd: { type: Type.STRING },
        },
        required: ["tempPassageKey", "isContinuationFromPrevPage", "passageType", "bodyMd"],
      },
    },
    questions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          examYear: { type: Type.INTEGER },
          questionNumber: { type: Type.INTEGER },
          paperType: { type: Type.STRING, enum: ["OBJ", "THEORY", "PRACTICAL"] },
          sectionInstruction: { type: Type.STRING, nullable: true },
          linkedTempPassageKey: { type: Type.STRING, nullable: true },
          stemMd: { type: Type.STRING },
          options: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                key: { type: Type.STRING },
                textMd: { type: Type.STRING },
              },
              required: ["key", "textMd"],
            },
          },
          printedAnswer: { type: Type.STRING, nullable: true },
          diagramBoxes: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                placement: { type: Type.STRING },
                altText: { type: Type.STRING },
                box2d: {
                  type: Type.ARRAY,
                  items: { type: Type.INTEGER },
                },
              },
              required: ["placement", "altText", "box2d"],
            },
          },
        },
        required: ["examYear", "questionNumber", "paperType", "stemMd", "options", "diagramBoxes"],
      },
    },
    answerKeyTableOnPage: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          examYear: { type: Type.INTEGER },
          questionNumber: { type: Type.INTEGER },
          answerKey: { type: Type.STRING },
        },
        required: ["examYear", "questionNumber", "answerKey"],
      },
    },
  },
  required: ["detectedPaperType", "passagesOnPage", "questions", "answerKeyTableOnPage"],
};

async function withRetry<T>(fn: () => Promise<T>, label: string, maxAttempts = 4): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const waitMs = Math.min(30_000, 1500 * Math.pow(2, attempt));
      console.warn(`[Retry ${attempt}/${maxAttempts}] ${label} failed, waiting ${waitMs}ms...`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

async function cropDiagramToRepoWebp(
  pageBuffer: Buffer,
  box2d: number[],
  outFilePath: string
): Promise<{ width: number; height: number } | null> {
  if (box2d.length !== 4) return null;
  const meta = await sharp(pageBuffer).metadata();
  const imgW = meta.width ?? 0;
  const imgH = meta.height ?? 0;
  if (!imgW || !imgH) return null;

  const [yMin, xMin, yMax, xMax] = box2d;
  const padX = Math.round(imgW * 0.008);
  const padY = Math.round(imgH * 0.008);

  const left = Math.max(0, Math.floor((xMin / 1000) * imgW) - padX);
  const top = Math.max(0, Math.floor((yMin / 1000) * imgH) - padY);
  const right = Math.min(imgW, Math.ceil((xMax / 1000) * imgW) + padX);
  const bottom = Math.min(imgH, Math.ceil((yMax / 1000) * imgH) + padY);

  const width = right - left;
  const height = bottom - top;
  if (width < 24 || height < 24) return null;

  await fs.mkdir(path.dirname(outFilePath), { recursive: true });
  await sharp(pageBuffer)
    .extract({ left, top, width, height })
    .webp({ quality: 82, effort: 5 })
    .toFile(outFilePath);

  return { width, height };
}

export async function extractBooklet(
  manifest: BookManifest,
  deadlineEpochMs: number
): Promise<ExtractionResult> {
  const checkpointDir = path.resolve("vault/checkpoints", manifest.bookId);
  const assetDir = path.resolve("vault/assets", manifest.subjectCode);
  await fs.mkdir(checkpointDir, { recursive: true });
  await fs.mkdir(assetDir, { recursive: true });

  const doc = await pdf(manifest.pdfPath, { scale: 2.4 });
  const totalPages = doc.length;

  const ledgerList = await loadBookletLedger();
  const existingEntry = ledgerList.find((b) => b.bookId === manifest.bookId);

  const currentEntry: BookletLedgerEntry = {
    bookId: manifest.bookId,
    sourceRef: manifest.sourceRef,
    examBody: manifest.defaultExamBody,
    subjectCode: manifest.subjectCode,
    variant: manifest.defaultVariant,
    institutionCode: manifest.institutionCode ?? "",
    facultyCode: manifest.facultyCode ?? "",
    pagesExtracted: existingEntry?.pagesExtracted ?? 0,
    pagesAudited: existingEntry?.pagesAudited ?? 0,
    totalPages,
    status: "extracting",
    updatedAt: new Date().toISOString(),
  };
  await upsertBookletLedger(currentEntry);

  let pageNum = 0;
  let newlyExtractedPages = 0;
  let hitDeadline = false;

  let carryYear: number | null = null;
  let carryInstruction: string | null = null;
  let carryPassageSummary: { key: string; preview: string } | null = null;

  for await (const rawPageBuffer of doc) {
    pageNum++;
    const checkpointPath = path.join(checkpointDir, `page-${String(pageNum).padStart(4, "0")}.json`);

    try {
      const cached = JSON.parse(await fs.readFile(checkpointPath, "utf8"));
      carryYear = cached.detectedExamYear ?? carryYear;
      carryInstruction = cached.activeSectionInstruction ?? carryInstruction;
      if (cached.passagesOnPage?.length > 0) {
        const lastP = cached.passagesOnPage[cached.passagesOnPage.length - 1];
        carryPassageSummary = { key: lastP.tempPassageKey, preview: String(lastP.bodyMd).slice(0, 120) };
      }
      continue;
    } catch {
      // Page not yet cached in repo
    }

    if (Date.now() >= deadlineEpochMs) {
      console.log(`[Budget] Reached runtime checkpoint before page ${pageNum}/${totalPages}. Committing progress to Git.`);
      hitDeadline = true;
      pageNum--;
      break;
    }

    const cleanPageBuffer = await sharp(rawPageBuffer).normalize().png().toBuffer();

    const prompt = `
You are digitizing a Nigerian ${manifest.defaultExamBody} (${manifest.subjectCode}) past-question booklet page.
Carryover state from previous page:
- Last active exam year: ${carryYear ?? "Unknown"}
- Last active section instruction: ${carryInstruction ?? "None"}
- Open passage from previous page: ${carryPassageSummary ? `${carryPassageSummary.key} ("${carryPassageSummary.preview}...")` : "None"}

Rules:
1. Extract every question cleanly in Markdown. Format ALL math, physics units, chemical formulas, and equations using KaTeX ($...$ inline, $$...$$ block).
2. Do NOT embed question numbers inside stemMd or option letters inside options[].textMd.
3. If a question belongs to the open passage from the previous page, set linkedTempPassageKey to "${carryPassageSummary?.key ?? ""}".
4. For ANY diagram, circuit, graph, map, or organic structure, return its tight bounding box in box2d as [ymin, xmin, ymax, xmax] normalized 0 to 1000, including axis labels. Do NOT include surrounding question text inside box2d.
5. If this page contains an answer-key grid at the back of a chapter/year, populate answerKeyTableOnPage.`.trim();

    const parsed = await withRetry(async () => {
      const response = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: [
          {
            inlineData: {
              mimeType: "image/png",
              data: cleanPageBuffer.toString("base64"),
            },
          },
          prompt,
        ],
        config: {
          responseMimeType: "application/json",
          responseSchema: pageExtractionSchema,
          temperature: 0.1,
          maxOutputTokens: 8192,
        },
      });
      return JSON.parse(response.text!);
    }, `${manifest.bookId} p.${pageNum}`);

    for (const q of parsed.questions ?? []) {
      q.croppedAssets = [];
      for (let i = 0; i < (q.diagramBoxes?.length ?? 0); i++) {
        const diag = q.diagramBoxes[i];
        const hash = crypto.randomBytes(4).toString("hex");
        const fileName = `${manifest.defaultExamBody.toLowerCase()}-${q.examYear || "yr"}-q${q.questionNumber}-${i}-${hash}.webp`;
        const localPath = path.join(assetDir, fileName);
        const dims = await cropDiagramToRepoWebp(cleanPageBuffer, diag.box2d, localPath);
        if (dims) {
          q.croppedAssets.push({
            placement: diag.placement,
            altText: diag.altText,
            repoPath: `vault/assets/${manifest.subjectCode}/${fileName}`,
            ...dims,
          });
        }
      }
    }

    carryYear = parsed.detectedExamYear ?? carryYear;
    carryInstruction = parsed.activeSectionInstruction ?? carryInstruction;
    if (parsed.passagesOnPage?.length > 0) {
      const lastP = parsed.passagesOnPage[parsed.passagesOnPage.length - 1];
      carryPassageSummary = {
        key: lastP.tempPassageKey,
        preview: String(lastP.bodyMd).slice(0, 120),
      };
    }

    await fs.writeFile(checkpointPath, JSON.stringify({ manifest, pageNum, ...parsed }, null, 2));
    newlyExtractedPages++;

    currentEntry.pagesExtracted = pageNum;
    currentEntry.updatedAt = new Date().toISOString();
    await upsertBookletLedger(currentEntry);

    console.log(`[Extract] ${manifest.bookId} p.${pageNum}/${totalPages}: ${parsed.questions?.length ?? 0} Qs`);
  }

  return {
    bookId: manifest.bookId,
    totalPages,
    processedThroughPage: pageNum,
    completed: !hitDeadline && pageNum >= totalPages,
    newlyExtractedPages,
  };
}
