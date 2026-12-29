import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { AppearanceRecord, CanonicalQuestionRecord } from "./lib/types.js";
import { QuestionFingerprint } from "./lib/dedupe.js";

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

function srcPrefix(sourceId: string | undefined): string {
  if (!sourceId) return "unknown";
  const parts = sourceId.split(":");
  return parts.length >= 2 ? `${parts[0]}:${parts[1]}` : parts[0];
}

function normalizeStemLoose(stem: string): string {
  return stem
    .toLowerCase()
    .replace(/^\s*(?:q(?:uestion)?\s*)?\d+[.)\]:\-]\s*/i, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hamming64(aHex: string, bHex: string): number {
  let x = BigInt("0x" + aHex) ^ BigInt("0x" + bHex);
  let dist = 0;
  while (x > 0n) {
    x &= x - 1n;
    dist++;
  }
  return dist;
}

function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  let inter = 0;
  for (const t of b) {
    if (setA.has(t)) inter++;
  }
  const union = setA.size + new Set(b).size - inter;
  return union === 0 ? 0 : inter / union;
}

const HTML_TAG_RE = /<\/?(?:p|br|div|span|b|i|u|strong|em|sub|sup|table|tr|td|th|ul|ol|li|font|img|a|h[1-6])\b[^>]*>/i;
const HTML_ENTITY_RE = /&(?:nbsp|amp|lt|gt|quot|apos|rsquo|lsquo|rdquo|ldquo|ndash|mdash|#\d+|#x[0-9a-f]+);/i;
const MOJIBAKE_RE = /â€[™œ˜“”–—]|Ã[\x80-\xBF]|Â[\s\u00A0]|[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/;
const BOILERPLATE_RE =
  /short or long answer \(free choice\)|myschool\.ng|passnownow|nigerianscholars|click here to|download the app/i;
const OPTION_PREFIX_RE = /^\s*(?:\([A-E]\)|[A-E][.)]\s)/;
const LEADING_QNUM_RE = /^\s*(?:question\s*\d+|\d{1,3}\s*[.)])\s+/i;
const YEAR_IN_STR_RE = /\b(19[789]\d|20[012]\d)\b/;

async function runProfile() {
  const qDir = path.resolve("vault/questions");
  const appDir = path.resolve("vault/appearances");
  const fpDir = path.resolve("vault/fingerprints");
  const files = (await fs.readdir(qDir)).filter((f) => f.endsWith(".jsonl")).sort();

  let totalQ = 0;
  let totalApp = 0;

  const paperTypeCounts: Record<string, number> = {};
  const keyStatusCounts: Record<string, number> = {};
  const difficultyCounts: Record<string, number> = {};
  const optionLenCounts: Record<string, number> = {};

  let withAnswer = 0;
  let withoutAnswer = 0;
  let withExplanation = 0;
  let withPassageId = 0;
  let longInlinePassageCandidates = 0;
  let withAssets = 0;

  const slugStats = {
    empty: 0,
    generic: 0,
    trailingHyphen: 0,
    overlongGt50: 0,
    clean: 0,
  };

  const noiseStats = {
    rawHtmlTag: 0,
    htmlEntity: 0,
    mojibakeOrControl: 0,
    boilerplateWatermark: 0,
    redundantOptionPrefix: 0,
    leadingQuestionNumber: 0,
    excessiveWhitespace: 0,
    leadingStrayPunct: 0,
  };

  const yearStats = {
    totalApp: 0,
    validYear: 0,
    zeroYear: 0,
    outOfRangeYear: 0,
    zeroYearRecoverableFromSourceId: 0,
    zeroQnum: 0,
    bySourceZeroYear: {} as Record<string, number>,
    byBodyValid: {} as Record<string, number>,
    byBodyZero: {} as Record<string, number>,
  };

  const keyAudit = {
    multiAppQuestions: 0,
    conflictingPrintedAnswers: 0,
    unverifiedRecoverableFromApps: 0,
    invalidObjAnswerKey: 0,
    sampleConflicts: [] as Array<{
      id: string;
      subj: string;
      verified: string;
      printedSet: string[];
      stem: string;
    }>,
  };

  const dedupeStats = {
    withinSubjectLooseExactGroups: 0,
    withinSubjectLooseExactExtraRows: 0,
    withinSubjectSimhashPairs: 0,
    crossSubjectExactGroups: 0,
    crossSubjectExactExtraRows: 0,
    crossSubjectTopPairs: {} as Record<string, number>,
    sampleWithinLoose: [] as Array<{ subj: string; ids: string[]; stem: string }>,
    sampleWithinSimhash: [] as Array<{
      subj: string;
      idA: string;
      idB: string;
      dist: number;
      jac: number;
      stemA: string;
      stemB: string;
    }>,
    sampleCrossSubject: [] as Array<{ subjects: string[]; ids: string[]; stem: string }>,
  };

  const bySubject: Array<{
    subject: string;
    questions: number;
    appearances: number;
    answerPct: number;
    explanationPct: number;
    yearPct: number;
    cleanSlugPct: number;
    noiseAny: number;
    looseDupExtra: number;
    simhashNearPairs: number;
  }> = [];

  // Cross-subject exact stem index
  const globalStemMap = new Map<string, Array<{ subj: string; id: string; stem: string }>>();

  for (const file of files) {
    const subj = file.replace(/-\d{3}\.jsonl$/, "");
    const questions = await readJsonl<CanonicalQuestionRecord>(path.join(qDir, file));
    const appearances = await readJsonl<AppearanceRecord>(path.join(appDir, file));
    const fingerprints = await readJsonl<QuestionFingerprint>(path.join(fpDir, file));

    totalQ += questions.length;
    totalApp += appearances.length;

    const appsByQ = new Map<string, AppearanceRecord[]>();
    let subjValidYear = 0;
    for (const a of appearances) {
      yearStats.totalApp++;
      const list = appsByQ.get(a.canonicalQuestionId) ?? [];
      list.push(a);
      appsByQ.set(a.canonicalQuestionId, list);

      const yr = a.examYear ?? 0;
      if (yr === 0) {
        yearStats.zeroYear++;
        const sp = srcPrefix(a.sourceId);
        yearStats.bySourceZeroYear[sp] = (yearStats.bySourceZeroYear[sp] ?? 0) + 1;
        yearStats.byBodyZero[a.examBody] = (yearStats.byBodyZero[a.examBody] ?? 0) + 1;
        if (YEAR_IN_STR_RE.test(a.sourceId ?? "")) {
          yearStats.zeroYearRecoverableFromSourceId++;
        }
      } else if (yr >= 1975 && yr <= 2026) {
        yearStats.validYear++;
        subjValidYear++;
        yearStats.byBodyValid[a.examBody] = (yearStats.byBodyValid[a.examBody] ?? 0) + 1;
      } else {
        yearStats.outOfRangeYear++;
      }

      if (!a.questionNumber) yearStats.zeroQnum++;
    }

    let subjAns = 0;
    let subjExp = 0;
    let subjCleanSlug = 0;
    let subjNoiseAny = 0;

    const subjLooseMap = new Map<string, CanonicalQuestionRecord[]>();
    const qById = new Map<string, CanonicalQuestionRecord>();

    for (const q of questions) {
      qById.set(q.id, q);
      paperTypeCounts[q.paperType] = (paperTypeCounts[q.paperType] ?? 0) + 1;
      keyStatusCounts[q.keyStatus] = (keyStatusCounts[q.keyStatus] ?? 0) + 1;
      const diffKey = String(q.difficulty ?? "null");
      difficultyCounts[diffKey] = (difficultyCounts[diffKey] ?? 0) + 1;
      const optLen = String((q.options ?? []).length);
      optionLenCounts[optLen] = (optionLenCounts[optLen] ?? 0) + 1;

      const ans = (q.verifiedAnswer ?? "").trim();
      if (ans.length > 0) {
        withAnswer++;
        subjAns++;
        if (q.paperType === "OBJ" && q.options.length > 0) {
          const validKeys = new Set(q.options.map((o) => o.key.trim().toUpperCase()));
          if (!validKeys.has(ans.toUpperCase())) {
            keyAudit.invalidObjAnswerKey++;
          }
        }
      } else {
        withoutAnswer++;
      }

      if ((q.explanationMd ?? "").trim().length > 0) {
        withExplanation++;
        subjExp++;
      }
      if (q.passageId) withPassageId++;
      else if ((subj === "ENG" || subj === "LIT") && (q.stemMd ?? "").length > 450) {
        longInlinePassageCandidates++;
      }
      if ((q.assets ?? []).length > 0) withAssets++;

      const slug = (q.syllabusTopicSlug ?? "").trim();
      if (!slug) slugStats.empty++;
      else if (slug.endsWith("/general") || slug === "general") slugStats.generic++;
      else if (slug.endsWith("-")) slugStats.trailingHyphen++;
      else if (slug.length > 50) slugStats.overlongGt50++;
      else {
        slugStats.clean++;
        subjCleanSlug++;
      }

      // Check appearances answer-key consistency
      const qApps = appsByQ.get(q.id) ?? [];
      if (qApps.length > 1) keyAudit.multiAppQuestions++;
      const printedSet = Array.from(
        new Set(
          qApps
            .map((a) => (a.printedAnswer ?? "").trim().toUpperCase())
            .filter((x) => /^[A-E]$/.test(x))
        )
      );
      if (printedSet.length > 1) {
        keyAudit.conflictingPrintedAnswers++;
        if (keyAudit.sampleConflicts.length < 10) {
          keyAudit.sampleConflicts.push({
            id: q.id,
            subj,
            verified: ans,
            printedSet,
            stem: q.stemMd.slice(0, 120),
          });
        }
      }
      if (ans.length === 0 && printedSet.length === 1) {
        keyAudit.unverifiedRecoverableFromApps++;
      }

      // Formatting noise
      const stem = q.stemMd ?? "";
      const optTexts = (q.options ?? []).map((o) => o.textMd ?? "");
      const combined = `${stem} ${optTexts.join(" ")} ${q.explanationMd ?? ""}`;
      let hasNoise = false;
      if (HTML_TAG_RE.test(combined)) {
        noiseStats.rawHtmlTag++;
        hasNoise = true;
      }
      if (HTML_ENTITY_RE.test(combined)) {
        noiseStats.htmlEntity++;
        hasNoise = true;
      }
      if (MOJIBAKE_RE.test(combined)) {
        noiseStats.mojibakeOrControl++;
        hasNoise = true;
      }
      if (BOILERPLATE_RE.test(combined)) {
        noiseStats.boilerplateWatermark++;
        hasNoise = true;
      }
      if (optTexts.some((t) => OPTION_PREFIX_RE.test(t))) {
        noiseStats.redundantOptionPrefix++;
        hasNoise = true;
      }
      if (LEADING_QNUM_RE.test(stem)) {
        noiseStats.leadingQuestionNumber++;
        hasNoise = true;
      }
      if (/[ \t]{2,}|\n{3,}|^\s|\s$/.test(stem)) {
        noiseStats.excessiveWhitespace++;
        hasNoise = true;
      }
      if (/^[.,;:]\s*[A-Za-z]/.test(stem)) {
        noiseStats.leadingStrayPunct++;
        hasNoise = true;
      }
      if (hasNoise) subjNoiseAny++;

      // Loose exact stem dedupe index (only stems >= 25 chars to avoid generic prompts)
      const loose = normalizeStemLoose(stem);
      if (loose.length >= 25) {
        const list = subjLooseMap.get(loose) ?? [];
        list.push(q);
        subjLooseMap.set(loose, list);

        const gList = globalStemMap.get(loose) ?? [];
        gList.push({ subj, id: q.id, stem: stem.slice(0, 110) });
        globalStemMap.set(loose, gList);
      }
    }

    // Count within-subject loose exact duplicates
    let subjLooseExtra = 0;
    for (const group of subjLooseMap.values()) {
      if (group.length > 1) {
        dedupeStats.withinSubjectLooseExactGroups++;
        const extra = group.length - 1;
        dedupeStats.withinSubjectLooseExactExtraRows += extra;
        subjLooseExtra += extra;
        if (dedupeStats.sampleWithinLoose.length < 10) {
          dedupeStats.sampleWithinLoose.push({
            subj,
            ids: group.map((g) => g.id),
            stem: group[0].stemMd.slice(0, 110),
          });
        }
      }
    }

    // Fast banded SimHash near-duplicate scan within subject (4 bands of 16 bits -> guarantees finding Hamming <= 3, and finds most <= 6)
    const bandBuckets = new Map<string, number[]>();
    for (let i = 0; i < fingerprints.length; i++) {
      const hex = fingerprints[i].simhashHex.padStart(16, "0");
      for (let b = 0; b < 4; b++) {
        const key = `${b}:${hex.slice(b * 4, b * 4 + 4)}`;
        const bucket = bandBuckets.get(key);
        if (bucket) bucket.push(i);
        else bandBuckets.set(key, [i]);
      }
    }

    const seenPairs = new Set<string>();
    let subjSimPairs = 0;
    for (const bucket of bandBuckets.values()) {
      if (bucket.length < 2 || bucket.length > 80) continue;
      for (let a = 0; a < bucket.length; a++) {
        for (let b = a + 1; b < bucket.length; b++) {
          const i = bucket[a];
          const j = bucket[b];
          const pairKey = i < j ? `${i}:${j}` : `${j}:${i}`;
          if (seenPairs.has(pairKey)) continue;
          seenPairs.add(pairKey);

          const fpA = fingerprints[i];
          const fpB = fingerprints[j];
          if (fpA.numericSig !== fpB.numericSig) continue;
          const dist = hamming64(fpA.simhashHex, fpB.simhashHex);
          if (dist <= 6) {
            const jac = jaccard(fpA.tokens, fpB.tokens);
            if (jac >= 0.72) {
              const qA = qById.get(fpA.canonicalId);
              const qB = qById.get(fpB.canonicalId);
              if (!qA || !qB) continue;
              // Skip if already counted in loose-exact
              if (normalizeStemLoose(qA.stemMd) === normalizeStemLoose(qB.stemMd)) continue;
              subjSimPairs++;
              dedupeStats.withinSubjectSimhashPairs++;
              if (dedupeStats.sampleWithinSimhash.length < 12) {
                dedupeStats.sampleWithinSimhash.push({
                  subj,
                  idA: qA.id,
                  idB: qB.id,
                  dist,
                  jac: Number(jac.toFixed(2)),
                  stemA: qA.stemMd.slice(0, 100),
                  stemB: qB.stemMd.slice(0, 100),
                });
              }
            }
          }
        }
      }
    }

    bySubject.push({
      subject: subj,
      questions: questions.length,
      appearances: appearances.length,
      answerPct: Number(((subjAns / Math.max(1, questions.length)) * 100).toFixed(1)),
      explanationPct: Number(((subjExp / Math.max(1, questions.length)) * 100).toFixed(1)),
      yearPct: Number(((subjValidYear / Math.max(1, appearances.length)) * 100).toFixed(1)),
      cleanSlugPct: Number(((subjCleanSlug / Math.max(1, questions.length)) * 100).toFixed(1)),
      noiseAny: subjNoiseAny,
      looseDupExtra: subjLooseExtra,
      simhashNearPairs: subjSimPairs,
    });
  }

  // Cross-subject exact stem duplicates
  for (const group of globalStemMap.values()) {
    const uniqueSubjs = Array.from(new Set(group.map((g) => g.subj))).sort();
    if (uniqueSubjs.length > 1) {
      dedupeStats.crossSubjectExactGroups++;
      dedupeStats.crossSubjectExactExtraRows += uniqueSubjs.length - 1;
      const pairKey = uniqueSubjs.join("+");
      dedupeStats.crossSubjectTopPairs[pairKey] =
        (dedupeStats.crossSubjectTopPairs[pairKey] ?? 0) + 1;
      if (dedupeStats.sampleCrossSubject.length < 10) {
        dedupeStats.sampleCrossSubject.push({
          subjects: uniqueSubjs,
          ids: group.map((g) => g.id),
          stem: group[0].stem,
        });
      }
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    totals: {
      canonicalQuestions: totalQ,
      appearances: totalApp,
      withAnswer,
      withoutAnswer,
      withExplanation,
      withPassageId,
      longInlinePassageCandidates,
      withAssets,
      paperTypeCounts,
      keyStatusCounts,
      difficultyCounts,
      optionLenCounts,
    },
    slugStats,
    noiseStats,
    yearStats,
    keyAudit,
    dedupeStats,
    bySubject: bySubject.sort((a, b) => b.questions - a.questions),
  };

  await fs.mkdir(path.resolve("docs"), { recursive: true });
  await fs.writeFile(
    path.resolve("docs/vault-profile.json"),
    JSON.stringify(report, null, 2) + "\n",
    "utf8"
  );

  // Print concise executive summary
  console.log("=== VAULT PROFILE SUMMARY ===");
  console.log(`Canonical Qs: ${totalQ.toLocaleString()} | Appearances: ${totalApp.toLocaleString()}`);
  console.log(
    `Answer Key: ${withAnswer.toLocaleString()} (${((withAnswer / totalQ) * 100).toFixed(1)}%) | Missing: ${withoutAnswer.toLocaleString()}`
  );
  console.log(
    `Explanation: ${withExplanation.toLocaleString()} (${((withExplanation / totalQ) * 100).toFixed(1)}%)`
  );
  console.log(
    `Passages linked: ${withPassageId.toLocaleString()} | Long inline ENG/LIT passage candidates (>450ch): ${longInlinePassageCandidates.toLocaleString()}`
  );
  console.log(`Paper types:`, paperTypeCounts);
  console.log(`Difficulty:`, difficultyCounts);
  console.log(`Option counts:`, optionLenCounts);
  console.log(`Topic slugs:`, slugStats);
  console.log(`Formatting noise:`, noiseStats);
  console.log(
    `Year coverage: valid=${yearStats.validYear.toLocaleString()} (${((yearStats.validYear / totalApp) * 100).toFixed(1)}%), zero=${yearStats.zeroYear.toLocaleString()}, outOfRange=${yearStats.outOfRangeYear}, recoverableFromSourceId=${yearStats.zeroYearRecoverableFromSourceId}`
  );
  console.log(
    `Zero-year by source:`,
    Object.entries(yearStats.bySourceZeroYear)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
  );
  console.log(`Answer-key audit:`, {
    multiAppQuestions: keyAudit.multiAppQuestions,
    conflictingPrintedAnswers: keyAudit.conflictingPrintedAnswers,
    unverifiedRecoverableFromApps: keyAudit.unverifiedRecoverableFromApps,
    invalidObjAnswerKey: keyAudit.invalidObjAnswerKey,
  });
  console.log(`Dedupe candidates:`, {
    withinSubjectLooseExactGroups: dedupeStats.withinSubjectLooseExactGroups,
    withinSubjectLooseExactExtraRows: dedupeStats.withinSubjectLooseExactExtraRows,
    withinSubjectSimhashPairs: dedupeStats.withinSubjectSimhashPairs,
    crossSubjectExactGroups: dedupeStats.crossSubjectExactGroups,
    topCrossSubjectPairs: Object.entries(dedupeStats.crossSubjectTopPairs)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10),
  });
}

runProfile().catch((err) => {
  console.error("[ProfileVault] Failed:", err);
  process.exit(1);
});
