import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  AppearanceRecord,
  CanonicalQuestionRecord,
  PassageRecord,
} from "./lib/types.js";
import { buildFingerprint, QuestionFingerprint } from "./lib/dedupe.js";
import { classifyQuestionCapture, CaptureAuditStatus } from "./audit-capture.js";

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

async function writeJsonl<T>(filePath: string, rows: T[]): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const content = rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");
  await fs.writeFile(filePath, content, "utf8");
}

/**
 * Unwraps `\?extbf{...}` -> `**...**` and `\?extit{...}` -> `*...*` while
 * respecting nested `{...}` groups inside the argument.
 */
function unwrapBrokenTexCommand(input: string, cmd: "extbf" | "extit", wrap: string): string {
  const re = new RegExp(`\\\\?${cmd}\\{`, "g");
  let text = input;
  for (let pass = 0; pass < 6; pass++) {
    re.lastIndex = 0;
    const m = re.exec(text);
    if (!m) break;
    const start = m.index;
    const contentStart = start + m[0].length;
    let depth = 1;
    let i = contentStart;
    while (i < text.length && depth > 0) {
      if (text[i] === "{" && text[i - 1] !== "\\") depth++;
      else if (text[i] === "}" && text[i - 1] !== "\\") depth--;
      i++;
    }
    if (depth !== 0) break;
    const inner = text.slice(contentStart, i - 1).trim();
    const replacement = inner.length > 0 ? `${wrap}${inner}${wrap}` : "";
    text = text.slice(0, start) + replacement + text.slice(i);
  }
  return text;
}

/**
 * Deterministically repairs Pandoc/LaTeX OCR artifacts and mismatched bracket typos
 * without altering mathematical meaning.
 */
export function repairOcrAndLatex(raw: string): string {
  if (!raw) return raw;
  let s = raw;

  // 1. Unwrap \extbf{...} / extbf{...} and \extit{...} / extit{...} (handles nested braces & glued prefixes like NHextbf)
  s = unwrapBrokenTexCommand(s, "extbf", "**");
  s = unwrapBrokenTexCommand(s, "extit", "*");

  // 2. Clean Pandoc empty-base super/subscripts like CH${}_{2}$ -> CH$_{2}$ and ${}^{35}_{17} -> $^{35}_{17}
  s = s.replace(/\$\{\}\^/g, "$^").replace(/\$\{\}_/g, "$_");
  s = s.replace(/\}\{\}\^/g, "}^").replace(/\}\{\}_/g, "}_");
  s = s.replace(/\$\\?o\s*\$/g, "→");

  // 3. Fix specific LaTeX & OCR typos observed in audit before generic bracket repair
  s = s.replace(/\\mathrm\{([A-Za-z]+)\]\}/g, "\\mathrm{$1}}]");
  s = s.replace(/\\mathrm\[([A-Za-z]+)\]\}/g, "\\mathrm{$1}}]");
  s = s.replace(/(\d+)\{(\d+\/\d+)\)/g, "$1($2)");
  s = s.replace(/\$I00\./g, "$100.");
  s = s.replace(/\$O\.(\d+)/g, "$$0.$1");
  s = s.replace(/(\{y:y is prime,\s*[−-]2\s*<\s*y\s*≤\s*25),/g, "$1},");
  s = s.replace(/(\b1990 OAU Convocation)\}/g, "$1)");

  // 4. Fix OCR mismatched brackets: [ ... } -> [ ... ] and { ... ] -> [ ... ]
  s = s.replace(/\[([^\[\]{}]{1,140})\}/g, "[$1]");
  s = s.replace(/\{([^\[\]{}]{1,140})\]/g, "[$1]");

  // 5. Collapse accidental empty bold/italic wrappers
  s = s.replace(/\*\*\s*\*\*/g, "").replace(/\uFFFD/g, "");
  return s;
}

interface QuarantinedRecord {
  reason: CaptureAuditStatus;
  quarantinedAt: string;
  question: CanonicalQuestionRecord;
  appearances: AppearanceRecord[];
  fingerprint: QuestionFingerprint | null;
}

export async function repairCaptureGaps(): Promise<{
  ocrRepairedQuestions: number;
  passagesLinked: number;
  passagesExtracted: number;
  quarantinedByReason: Record<string, number>;
}> {
  const pasDir = path.resolve("vault/passages");
  const qDir = path.resolve("vault/questions");
  const appDir = path.resolve("vault/appearances");
  const fpDir = path.resolve("vault/fingerprints");
  const quarantineDir = path.resolve("vault/quarantine");

  // Load existing passages
  const knownPassageIds = new Set<string>();
  const engPasPath = path.join(pasDir, "ENG-001.jsonl");
  const engPassages = await readJsonl<PassageRecord>(engPasPath);
  if (fsSync.existsSync(pasDir)) {
    for (const f of (await fs.readdir(pasDir)).filter((x) => x.endsWith(".jsonl"))) {
      for (const p of await readJsonl<PassageRecord>(path.join(pasDir, f))) {
        knownPassageIds.add(p.id);
      }
    }
  }

  let passagesExtracted = 0;
  let passagesLinked = 0;

  // Step A: Extract the JAMB 2004 Blue Moon ("near neighbour") passage from q_eng_7d4df570-580 if needed
  const engQPath = path.join(qDir, "ENG-001.jsonl");
  const engQuestionsPre = await readJsonl<CanonicalQuestionRecord>(engQPath);
  let blueMoonPassageId: string | null = null;
  const existingBlueMoon = engPassages.find((p) =>
    (p.bodyMd ?? "").toLowerCase().includes("near neighbour")
  );
  if (existingBlueMoon) {
    blueMoonPassageId = existingBlueMoon.id;
  } else {
    const donor = engQuestionsPre.find((q) => q.id === "q_eng_7d4df570-580");
    if (donor && donor.stemMd.length > 400) {
      const bodyMd = donor.stemMd
        .replace(/^Read the passage below carefully and answer the questions that follow\.\s*/i, "")
        .replace(/\s*(?:The phrase|According to the passage|Which of the following)[\s\S]*$/i, "")
        .trim();
      if (bodyMd.length > 300) {
        const contentHash = crypto.createHash("sha256").update(bodyMd).digest("hex");
        blueMoonPassageId = `pas_${contentHash.slice(0, 24)}`;
        if (!knownPassageIds.has(blueMoonPassageId)) {
          engPassages.push({
            id: blueMoonPassageId,
            subjectCode: "ENG",
            passageType: "comprehension",
            title: "Blue Moon & Atmosphere (JAMB 2004)",
            bodyMd,
            contentHash,
            createdAt: new Date().toISOString(),
          });
          knownPassageIds.add(blueMoonPassageId);
          await writeJsonl(engPasPath, engPassages);
          passagesExtracted++;
        }
      }
    }
  }

  // Known verified passage links for ENG questions whose passages already exist in vault/passages/ENG-001.jsonl
  const VERIFIED_PASSAGE_LINKS: Record<string, string> = {
    "q_eng_24d3e529-f2f": "pas_a5c2e3dcf13cda6fede29f17", // JAMB 2015 Motor Car (1910)
    "q_eng_8d0c0d58-3ef": "pas_7d912926a03c5cac3b30174b", // JAMB 2020 Theatre & Drama
    "q_eng_4abc9c2a-ab7": "pas_7d912926a03c5cac3b30174b", // JAMB 2020 Theatre & Drama
    "q_eng_92ca5c4b-a48": "pas_32b0d24021cd90f0427af81a", // JAMB 2020 University Financing
    "q_eng_931c0e64-528": "pas_32b0d24021cd90f0427af81a", // JAMB 2020 University Financing
  };
  if (blueMoonPassageId) {
    VERIFIED_PASSAGE_LINKS["q_eng_e47edd3d-fb4"] = blueMoonPassageId;
  }

  let ocrRepairedQuestions = 0;
  const quarantinedByReason: Record<string, number> = {};
  const quarantinedBuckets = new Map<CaptureAuditStatus, QuarantinedRecord[]>();

  const files = (await fs.readdir(qDir)).filter((f) => f.endsWith(".jsonl")).sort();

  for (const file of files) {
    const qPath = path.join(qDir, file);
    const appPath = path.join(appDir, file);
    const fpPath = path.join(fpDir, file);

    const questions = await readJsonl<CanonicalQuestionRecord>(qPath);
    const appearances = await readJsonl<AppearanceRecord>(appPath);
    const fingerprints = await readJsonl<QuestionFingerprint>(fpPath);

    const appsByQ = new Map<string, AppearanceRecord[]>();
    for (const a of appearances) {
      const list = appsByQ.get(a.canonicalQuestionId) ?? [];
      list.push(a);
      appsByQ.set(a.canonicalQuestionId, list);
    }
    const fpByQ = new Map<string, QuestionFingerprint>();
    for (const fp of fingerprints) {
      fpByQ.set(fp.canonicalId, fp);
    }

    const keptQuestions: CanonicalQuestionRecord[] = [];
    const keptQuestionIds = new Set<string>();
    const updatedFpIds = new Set<string>();
    let modified = false;

    for (const q of questions) {
      // 1. Link verified passage if applicable
      const targetPas = VERIFIED_PASSAGE_LINKS[q.id];
      if (targetPas && knownPassageIds.has(targetPas) && q.passageId !== targetPas) {
        q.passageId = targetPas;
        passagesLinked++;
        modified = true;
      }

      // 2. Apply deterministic OCR/LaTeX repair to stem, options, and explanation
      const origStem = q.stemMd ?? "";
      const newStem = repairOcrAndLatex(origStem);
      let qChanged = newStem !== origStem;
      if (qChanged) q.stemMd = newStem;

      for (const opt of q.options ?? []) {
        const origOpt = opt.textMd ?? "";
        const newOpt = repairOcrAndLatex(origOpt);
        if (newOpt !== origOpt) {
          opt.textMd = newOpt;
          qChanged = true;
        }
      }

      if (q.explanationMd) {
        const newExp = repairOcrAndLatex(q.explanationMd);
        if (newExp !== q.explanationMd) {
          q.explanationMd = newExp;
          qChanged = true;
        }
      }

      if (qChanged) {
        ocrRepairedQuestions++;
        updatedFpIds.add(q.id);
        modified = true;
      }

      // 3. Re-evaluate capture status; quarantine if still genuinely unrecoverable
      const status = classifyQuestionCapture(q, knownPassageIds);
      if (status !== "capture_verified") {
        quarantinedByReason[status] = (quarantinedByReason[status] ?? 0) + 1;
        const bucket = quarantinedBuckets.get(status) ?? [];
        bucket.push({
          reason: status,
          quarantinedAt: new Date().toISOString(),
          question: q,
          appearances: appsByQ.get(q.id) ?? [],
          fingerprint: fpByQ.get(q.id) ?? null,
        });
        quarantinedBuckets.set(status, bucket);
        modified = true;
        continue;
      }

      keptQuestions.push(q);
      keptQuestionIds.add(q.id);
    }

    if (modified) {
      await writeJsonl(qPath, keptQuestions);

      const keptApps = appearances.filter((a) => keptQuestionIds.has(a.canonicalQuestionId));
      if (keptApps.length !== appearances.length) {
        await writeJsonl(appPath, keptApps);
      }

      const qById = new Map(keptQuestions.map((q) => [q.id, q]));
      const keptFps: QuestionFingerprint[] = [];
      for (const fp of fingerprints) {
        if (!keptQuestionIds.has(fp.canonicalId)) continue;
        if (updatedFpIds.has(fp.canonicalId)) {
          const q = qById.get(fp.canonicalId)!;
          keptFps.push(buildFingerprint(q.id, q.stemMd, q.options, q.verifiedAnswer ?? ""));
        } else {
          keptFps.push(fp);
        }
      }
      await writeJsonl(fpPath, keptFps);
    }
  }

  // Write non-destructive quarantine files (deduplicated by question ID)
  await fs.mkdir(quarantineDir, { recursive: true });
  for (const [reason, newItems] of quarantinedBuckets.entries()) {
    const outPath = path.join(quarantineDir, `${reason}.jsonl`);
    const existing = await readJsonl<QuarantinedRecord>(outPath);
    const byId = new Map<string, QuarantinedRecord>();
    for (const item of existing) byId.set(item.question.id, item);
    for (const item of newItems) byId.set(item.question.id, item);
    await writeJsonl(outPath, Array.from(byId.values()));
  }

  console.log(
    `[RepairCaptureGaps] Repaired OCR/LaTeX on ${ocrRepairedQuestions} Qs, extracted ${passagesExtracted} passage(s), linked ${passagesLinked} passage(s), quarantined:`,
    quarantinedByReason
  );

  return {
    ocrRepairedQuestions,
    passagesLinked,
    passagesExtracted,
    quarantinedByReason,
  };
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve("scripts/repair-capture-gaps.ts");
if (isMainModule) {
  repairCaptureGaps().catch((err) => {
    console.error("[RepairCaptureGaps] Failed:", err);
    process.exit(1);
  });
}
