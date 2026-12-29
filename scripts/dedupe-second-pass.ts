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

async function writeJsonl<T>(filePath: string, rows: T[]): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const content = rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");
  await fs.writeFile(filePath, content, "utf8");
}

function normalizeStemKey(stem: string): string {
  return stem
    .toLowerCase()
    .replace(/^\s*(?:q(?:uestion)?\s*)?\d+[.)\]:\-]\s*/i, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeOptionText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Order-independent option signature.
 * Preserves case if the options rely on casing (e.g., genotypes TT/Tt/tt or stress PHO-to/Pho-TO).
 */
function optionSetSignature(q: CanonicalQuestionRecord): string {
  const opts = (q.options ?? []).map((o) => (o.textMd ?? "").trim()).filter(Boolean);
  if (opts.length === 0) return "NO_OPTS";
  const ci = opts.map(normalizeOptionText);
  const needsCase = new Set(ci).size < opts.length;
  const normalized = needsCase
    ? opts.map((t) => t.replace(/\s+/g, " ").trim())
    : ci;
  return normalized.sort().join(" || ");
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
  for (const t of b) if (setA.has(t)) inter++;
  const union = setA.size + new Set(b).size - inter;
  return union === 0 ? 0 : inter / union;
}

function richnessScore(q: CanonicalQuestionRecord): number {
  let score = 0;
  if ((q.assets ?? []).length > 0) score += 100;
  if (q.passageId) score += 50;
  if ((q.verifiedAnswer ?? "").trim().length > 0) score += 20;
  if ((q.explanationMd ?? "").trim().length > 0) score += 15;
  if (q.syllabusTopicSlug && !q.syllabusTopicSlug.endsWith("/general")) score += 5;
  score += Math.min(10, Math.floor((q.stemMd ?? "").length / 40));
  return score;
}

export async function runSecondPassDedupe(): Promise<{
  exactAutoMerged: number;
  appearancesRelinked: number;
  remainingCanonical: number;
  reviewSameStemDiffOpts: number;
  reviewSimhashNearPairs: number;
  reviewCrossSubjectGroups: number;
}> {
  const qDir = path.resolve("vault/questions");
  const appDir = path.resolve("vault/appearances");
  const fpDir = path.resolve("vault/fingerprints");
  const files = (await fs.readdir(qDir)).filter((f) => f.endsWith(".jsonl")).sort();

  let exactAutoMerged = 0;
  let appearancesRelinked = 0;
  let remainingCanonical = 0;

  const mergedArchive: Array<{
    mergedIntoId: string;
    subjectCode: string;
    mergedAt: string;
    duplicateQuestion: CanonicalQuestionRecord;
  }> = [];

  const reviewSameStemDiffOpts: Array<{
    subjectCode: string;
    ids: string[];
    stem: string;
  }> = [];

  const reviewSimhashNearPairs: Array<{
    subjectCode: string;
    idA: string;
    idB: string;
    hamming: number;
    jaccard: number;
    stemA: string;
    stemB: string;
  }> = [];

  const globalStemIndex = new Map<string, Array<{ subjectCode: string; id: string; stem: string }>>();

  for (const file of files) {
    const subj = file.replace(/-\d{3}\.jsonl$/, "");
    const qPath = path.join(qDir, file);
    const appPath = path.join(appDir, file);
    const fpPath = path.join(fpDir, file);

    const questions = await readJsonl<CanonicalQuestionRecord>(qPath);
    const appearances = await readJsonl<AppearanceRecord>(appPath);
    const fingerprints = await readJsonl<QuestionFingerprint>(fpPath);

    // Group by (paperType + normalized stem + order-independent option signature)
    const exactBuckets = new Map<string, CanonicalQuestionRecord[]>();
    const stemOnlyBuckets = new Map<string, CanonicalQuestionRecord[]>();

    for (const q of questions) {
      const stemKey = normalizeStemKey(q.stemMd ?? "");
      if (stemKey.length >= 25) {
        const sList = stemOnlyBuckets.get(`${q.paperType}|${stemKey}`) ?? [];
        sList.push(q);
        stemOnlyBuckets.set(`${q.paperType}|${stemKey}`, sList);
      }

      // Auto-merge requires non-trivial stem (>=25 chars) and matching paperType + order-independent options
      // Plus passageId compatibility (never merge two questions bound to different passages)
      if (stemKey.length >= 25) {
        const optSig = optionSetSignature(q);
        const pasBucket = q.passageId ?? "";
        const key = `${q.paperType}|${stemKey}|${optSig}|${pasBucket}`;
        const list = exactBuckets.get(key) ?? [];
        list.push(q);
        exactBuckets.set(key, list);
      }
    }

    const redirectMap = new Map<string, string>(); // loserId -> winnerId

    for (const group of exactBuckets.values()) {
      if (group.length < 2) continue;

      // Safety guard: never merge two questions that have DIFFERENT diagram assets
      const assetPaths = new Set(
        group
          .flatMap((g) => (g.assets ?? []).map((a) => a.repoPath))
          .filter(Boolean)
      );
      if (assetPaths.size > 1) continue;

      // Pick richest winner
      group.sort((a, b) => richnessScore(b) - richnessScore(a));
      const winner = group[0];

      for (let i = 1; i < group.length; i++) {
        const loser = group[i];
        redirectMap.set(loser.id, winner.id);
        exactAutoMerged++;
        mergedArchive.push({
          mergedIntoId: winner.id,
          subjectCode: subj,
          mergedAt: new Date().toISOString(),
          duplicateQuestion: loser,
        });
      }
    }

    const keptQuestions = questions.filter((q) => !redirectMap.has(q.id));
    remainingCanonical += keptQuestions.length;

    if (redirectMap.size > 0) {
      const updatedApps = appearances.map((a) => {
        const target = redirectMap.get(a.canonicalQuestionId);
        if (target) {
          appearancesRelinked++;
          return { ...a, canonicalQuestionId: target };
        }
        return a;
      });
      const keptFps = fingerprints.filter((fp) => !redirectMap.has(fp.canonicalId));

      await writeJsonl(qPath, keptQuestions);
      await writeJsonl(appPath, updatedApps);
      await writeJsonl(fpPath, keptFps);
    }

    // Build post-merge review candidates (read-only)
    const keptById = new Map(keptQuestions.map((q) => [q.id, q]));
    const keptFps = fingerprints.filter((fp) => keptById.has(fp.canonicalId));

    // 1. Same stem, different options (within subject)
    const postStemMap = new Map<string, CanonicalQuestionRecord[]>();
    for (const q of keptQuestions) {
      const sk = normalizeStemKey(q.stemMd ?? "");
      if (sk.length >= 25) {
        const list = postStemMap.get(sk) ?? [];
        list.push(q);
        postStemMap.set(sk, list);

        const gList = globalStemIndex.get(sk) ?? [];
        gList.push({ subjectCode: subj, id: q.id, stem: q.stemMd.slice(0, 120) });
        globalStemIndex.set(sk, gList);
      }
    }
    for (const grp of postStemMap.values()) {
      if (grp.length > 1) {
        reviewSameStemDiffOpts.push({
          subjectCode: subj,
          ids: grp.map((g) => g.id),
          stem: grp[0].stemMd.slice(0, 120),
        });
      }
    }

    // 2. Banded SimHash near-duplicate review candidates (Hamming <= 6, Jaccard >= 0.75, same numericSig)
    const bandBuckets = new Map<string, number[]>();
    for (let i = 0; i < keptFps.length; i++) {
      const hex = keptFps[i].simhashHex.padStart(16, "0");
      for (let b = 0; b < 4; b++) {
        const key = `${b}:${hex.slice(b * 4, b * 4 + 4)}`;
        const bucket = bandBuckets.get(key);
        if (bucket) bucket.push(i);
        else bandBuckets.set(key, [i]);
      }
    }

    const seenPairs = new Set<string>();
    for (const bucket of bandBuckets.values()) {
      if (bucket.length < 2 || bucket.length > 80) continue;
      for (let a = 0; a < bucket.length; a++) {
        for (let b = a + 1; b < bucket.length; b++) {
          const i = bucket[a];
          const j = bucket[b];
          const pk = i < j ? `${i}:${j}` : `${j}:${i}`;
          if (seenPairs.has(pk)) continue;
          seenPairs.add(pk);

          const fpA = keptFps[i];
          const fpB = keptFps[j];
          if (fpA.numericSig !== fpB.numericSig) continue;
          const dist = hamming64(fpA.simhashHex, fpB.simhashHex);
          if (dist <= 6) {
            const jac = jaccard(fpA.tokens, fpB.tokens);
            if (jac >= 0.75) {
              const qA = keptById.get(fpA.canonicalId);
              const qB = keptById.get(fpB.canonicalId);
              if (!qA || !qB) continue;
              if (normalizeStemKey(qA.stemMd) === normalizeStemKey(qB.stemMd)) continue;
              reviewSimhashNearPairs.push({
                subjectCode: subj,
                idA: qA.id,
                idB: qB.id,
                hamming: dist,
                jaccard: Number(jac.toFixed(2)),
                stemA: qA.stemMd.slice(0, 120),
                stemB: qB.stemMd.slice(0, 120),
              });
            }
          }
        }
      }
    }
  }

  // 3. Cross-subject exact-stem review candidates
  const reviewCrossSubjectGroups: Array<{
    subjects: string[];
    ids: string[];
    stem: string;
  }> = [];
  for (const grp of globalStemIndex.values()) {
    const subjs = Array.from(new Set(grp.map((g) => g.subjectCode))).sort();
    if (subjs.length > 1) {
      reviewCrossSubjectGroups.push({
        subjects: subjs,
        ids: grp.map((g) => g.id),
        stem: grp[0].stem,
      });
    }
  }

  if (mergedArchive.length > 0) {
    const archivePath = path.resolve("vault/quarantine/merged_duplicates.jsonl");
    const existing = await readJsonl<typeof mergedArchive[number]>(archivePath);
    const byId = new Map(existing.map((r) => [r.duplicateQuestion.id, r]));
    for (const r of mergedArchive) byId.set(r.duplicateQuestion.id, r);
    await writeJsonl(archivePath, Array.from(byId.values()));
  }

  const reviewReport = {
    generatedAt: new Date().toISOString(),
    summary: {
      exactAutoMerged,
      appearancesRelinked,
      remainingCanonical,
      reviewSameStemDiffOptsCount: reviewSameStemDiffOpts.length,
      reviewSimhashNearPairsCount: reviewSimhashNearPairs.length,
      reviewCrossSubjectGroupsCount: reviewCrossSubjectGroups.length,
    },
    sameStemDifferentOptions: reviewSameStemDiffOpts,
    simhashNearPairs: reviewSimhashNearPairs,
    crossSubjectExactStems: reviewCrossSubjectGroups,
  };

  await fs.mkdir(path.resolve("docs"), { recursive: true });
  await fs.writeFile(
    path.resolve("docs/dedupe-review.json"),
    JSON.stringify(reviewReport, null, 2) + "\n",
    "utf8"
  );

  console.log(
    `[DedupeSecondPass] Auto-merged ${exactAutoMerged} exact (stem + order-independent options) duplicates (${appearancesRelinked} appearances relinked). Remaining canonical: ${remainingCanonical.toLocaleString()}. Review-only: sameStemDiffOpts=${reviewSameStemDiffOpts.length}, simhashNearPairs=${reviewSimhashNearPairs.length}, crossSubject=${reviewCrossSubjectGroups.length}.`
  );

  return {
    exactAutoMerged,
    appearancesRelinked,
    remainingCanonical,
    reviewSameStemDiffOpts: reviewSameStemDiffOpts.length,
    reviewSimhashNearPairs: reviewSimhashNearPairs.length,
    reviewCrossSubjectGroups: reviewCrossSubjectGroups.length,
  };
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve("scripts/dedupe-second-pass.ts");
if (isMainModule) {
  runSecondPassDedupe().catch((err) => {
    console.error("[DedupeSecondPass] Failed:", err);
    process.exit(1);
  });
}
