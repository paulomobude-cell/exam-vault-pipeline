import crypto from "node:crypto";

export interface QuestionFingerprint {
  canonicalId: string;
  exactHash: string;
  simhashHex: string;
  numericSig: string;
  tokens: string[];
  answerKey: string;
}

const NEGATION_WORDS = new Set(["not", "except", "never", "false", "incorrect", "least", "unlike", "neither"]);

export function normalizeTextForHash(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[^\w\d\s+\-*/=^<>%]/g, "")
    .trim();
}

/**
 * Extracts every number, fraction, chemical stoichiometry digit, and negation word.
 * Prevents merging two questions where only numbers changed (e.g. "20 m/s" vs "30 m/s")
 * or polarity flipped ("which is true" vs "which is NOT true").
 */
export function extractNumericAndNegationSig(stem: string, optionsText: string): string {
  const combined = `${stem} || ${optionsText}`.toLowerCase();
  const nums = combined.match(/-?\d+(?:\.\d+)?/g) ?? [];
  const words = combined.split(/\W+/).filter((w) => NEGATION_WORDS.has(w));
  return `N:[${nums.join(",")}]|NEG:[${words.sort().join(",")}]`;
}

export function tokenizeShingles(text: string): string[] {
  const norm = normalizeTextForHash(text);
  const words = norm.split(" ").filter((w) => w.length > 1);
  if (words.length <= 3) return words;
  const shingles: string[] = [];
  for (let i = 0; i < words.length - 1; i++) {
    shingles.push(`${words[i]}_${words[i + 1]}`);
  }
  return shingles;
}

function fnv1a64(str: string): bigint {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let i = 0; i < str.length; i++) {
    hash ^= BigInt(str.charCodeAt(i));
    hash = BigInt.asUintN(64, hash * prime);
  }
  return hash;
}

/**
 * Pure TypeScript 64-bit SimHash — zero AI embeddings or external API keys required.
 */
export function computeSimhash64Hex(tokens: string[]): string {
  const weights = new Int32Array(64);
  for (const tok of tokens) {
    const h = fnv1a64(tok);
    for (let bit = 0n; bit < 64n; bit++) {
      if ((h >> bit) & 1n) weights[Number(bit)] += 1;
      else weights[Number(bit)] -= 1;
    }
  }
  let out = 0n;
  for (let bit = 0; bit < 64; bit++) {
    if (weights[bit] > 0) out |= 1n << BigInt(bit);
  }
  return out.toString(16).padStart(16, "0");
}

export function hammingDistance64(hexA: string, hexB: string): number {
  let xor = BigInt(`0x${hexA}`) ^ BigInt(`0x${hexB}`);
  let dist = 0;
  while (xor > 0n) {
    xor &= xor - 1n;
    dist++;
  }
  return dist;
}

export function jaccardSimilarity(tokensA: string[], tokensB: string[]): number {
  if (tokensA.length === 0 && tokensB.length === 0) return 1;
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let inter = 0;
  for (const t of setA) if (setB.has(t)) inter++;
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function buildFingerprint(
  canonicalId: string,
  stemMd: string,
  options: Array<{ key: string; textMd: string }>,
  answerKey: string
): QuestionFingerprint {
  const optsJoined = options.map((o) => o.textMd).join(" | ");
  const fullNorm = `${normalizeTextForHash(stemMd)} || ${normalizeTextForHash(optsJoined)}`;
  const exactHash = crypto.createHash("sha256").update(fullNorm).digest("hex").slice(0, 32);
  const tokens = tokenizeShingles(stemMd);
  const simhashHex = computeSimhash64Hex(tokens);
  const numericSig = extractNumericAndNegationSig(stemMd, optsJoined);

  return {
    canonicalId,
    exactHash,
    simhashHex,
    numericSig,
    tokens,
    answerKey: answerKey.trim().toUpperCase(),
  };
}

/**
 * 6-Band LSH index over 64-bit SimHash (bands of 11+11+11+11+10+10 = 64 bits).
 * By the Pigeonhole Principle, any two 64-bit hashes with Hamming distance <= 5
 * MUST share at least 1 identical band — guaranteeing 100% exact recall in O(1) time.
 */
export class SimHashBandIndex {
  private bands: Array<Map<number, Array<{ fp: QuestionFingerprint; hash: bigint }>>> = [
    new Map(),
    new Map(),
    new Map(),
    new Map(),
    new Map(),
    new Map(),
  ];

  private static extractBands(h: bigint): [number, number, number, number, number, number] {
    return [
      Number(h & 0x7ffn),
      Number((h >> 11n) & 0x7ffn),
      Number((h >> 22n) & 0x7ffn),
      Number((h >> 33n) & 0x7ffn),
      Number((h >> 44n) & 0x3ffn),
      Number((h >> 54n) & 0x3ffn),
    ];
  }

  add(fp: QuestionFingerprint): void {
    const hash = BigInt(`0x${fp.simhashHex}`);
    const entry = { fp, hash };
    const keys = SimHashBandIndex.extractBands(hash);
    for (let i = 0; i < 6; i++) {
      const bucket = this.bands[i].get(keys[i]);
      if (bucket) bucket.push(entry);
      else this.bands[i].set(keys[i], [entry]);
    }
  }

  queryNearMatches(
    candidate: Omit<QuestionFingerprint, "canonicalId">,
    maxHamming = 5
  ): QuestionFingerprint | null {
    const candHash = BigInt(`0x${candidate.simhashHex}`);
    const keys = SimHashBandIndex.extractBands(candHash);
    const seen = new Set<string>();

    for (let i = 0; i < 6; i++) {
      const bucket = this.bands[i].get(keys[i]);
      if (!bucket) continue;
      for (const { fp, hash } of bucket) {
        if (fp.numericSig !== candidate.numericSig) continue;
        if (seen.has(fp.canonicalId)) continue;
        seen.add(fp.canonicalId);

        let xor = candHash ^ hash;
        let dist = 0;
        while (xor > 0n) {
          xor &= xor - 1n;
          dist++;
          if (dist > maxHamming) break;
        }
        if (dist <= maxHamming) {
          const jac = jaccardSimilarity(candidate.tokens, fp.tokens);
          if (jac >= 0.86) return fp;
        }
      }
    }
    return null;
  }
}

export function findMatchingClone(
  candidate: Omit<QuestionFingerprint, "canonicalId">,
  existing: QuestionFingerprint[],
  exactMap: Map<string, QuestionFingerprint>,
  bandIndex?: SimHashBandIndex
): QuestionFingerprint | null {
  const exact = exactMap.get(candidate.exactHash);
  if (exact) return exact;

  if (bandIndex) {
    return bandIndex.queryNearMatches(candidate, 5);
  }

  for (const item of existing) {
    if (item.numericSig !== candidate.numericSig) continue;
    const dist = hammingDistance64(candidate.simhashHex, item.simhashHex);
    if (dist <= 5) {
      const jac = jaccardSimilarity(candidate.tokens, item.tokens);
      if (jac >= 0.86) return item;
    }
  }
  return null;
}
