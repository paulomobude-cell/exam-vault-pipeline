import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { AppearanceRecord, CanonicalQuestionRecord } from "./lib/types.js";
import { buildFingerprint, QuestionFingerprint } from "./lib/dedupe.js";
import { repairOcrAndLatex } from "./repair-capture-gaps.js";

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

const BOILERPLATE_PATTERNS: RegExp[] = [
  /\s*This is a short or long answer \(free choice\) question\.\s*The student will not be provided with options and will be required to enter their answer in a provided field\.?/gi,
  /\s*\*?\s*https?:\/\/(?:www\.)?(?:passnownow|myschool|nigerianscholars)\.(?:com|ng)[^\s*]*\*?/gi,
  /\s*Click here to view (?:the )?(?:answer|solution|explanation)s?\.?/gi,
  /\s*Download the app[^\n.]*\.?/gi,
];

const HTML_ENTITY_MAP: Record<string, string> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
  "&#039;": "'",
  "&#39;": "'",
  "&rsquo;": "'",
  "&lsquo;": "'",
  "&rdquo;": '"',
  "&ldquo;": '"',
  "&ndash;": "–",
  "&mdash;": "—",
  "&times;": "×",
  "&divide;": "÷",
  "&deg;": "°",
  "&plusmn;": "±",
  "&le;": "≤",
  "&ge;": "≥",
};

/**
 * Deterministic text normalizer for stems, options, and explanations:
 *  - Repairs control-char-mangled LaTeX (\x0crac -> \frac, \x08eta -> \beta, stray \t before *)
 *  - Strips upstream boilerplate/watermarks
 *  - Converts residual HTML tags/entities cleanly to Markdown/LaTeX
 *  - Repairs mojibake UTF-8 sequences
 *  - Normalizes whitespace and newlines
 */
export function normalizeQuestionText(raw: string, kind: "stem" | "option" | "explanation"): string {
  if (!raw) return "";
  let s = raw;

  // 1. Repair control characters from unescaped LaTeX backslashes (\f, \b, \r, \t)
  s = s
    .replace(/\x0crac\b/g, "\\frac")
    .replace(/\x0corall\b/g, "\\forall")
    .replace(/\x08eta\b/g, "\\beta")
    .replace(/\x08ar\b/g, "\\bar")
    .replace(/\x08egin\b/g, "\\begin")
    .replace(/\x08inom\b/g, "\\binom")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFD]/g, "");

  // Clean stray tabs glued onto italic/bold markdown (e.g. "\t*r*" from "\textit{r}")
  s = s.replace(/\t(?=\*)/g, " ").replace(/\t+/g, " ");

  // 2. Repair common UTF-8 mojibake sequences
  s = s
    .replace(/â€™/g, "'")
    .replace(/â€˜/g, "'")
    .replace(/â€œ/g, '"')
    .replace(/â€\u009d|â€/g, '"')
    .replace(/â€“/g, "–")
    .replace(/â€”/g, "—")
    .replace(/Â\u00A0|Â /g, " ")
    .replace(/\u00A0/g, " ");

  // 3. Strip upstream boilerplate/watermarks
  for (const re of BOILERPLATE_PATTERNS) {
    s = s.replace(re, "");
  }

  // 4. Convert residual HTML tags & entities
  s = s
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>\s*<p[^>]*>/gi, "\n\n")
    .replace(/<\/?p[^>]*>/gi, "")
    .replace(/<sup>([\s\S]*?)<\/sup>/gi, "^{$1}")
    .replace(/<sub>([\s\S]*?)<\/sub>/gi, "_{$1}")
    .replace(/<(?:b|strong)[^>]*>([\s\S]*?)<\/(?:b|strong)>/gi, "**$1**")
    .replace(/<(?:i|em)[^>]*>([\s\S]*?)<\/(?:i|em)>/gi, "*$1*")
    .replace(/<u[^>]*>([\s\S]*?)<\/u>/gi, "__$1__")
    .replace(/<\/?(?:div|span|font|ul|ol|li|table|tr|td|th|h[1-6]|a|img)\b[^>]*>/gi, " ");

  s = s.replace(
    /&(?:nbsp|amp|lt|gt|quot|apos|#0?39|rsquo|lsquo|rdquo|ldquo|ndash|mdash|times|divide|deg|plusmn|le|ge);/gi,
    (m) => HTML_ENTITY_MAP[m.toLowerCase()] ?? m
  );

  // 5. Run OCR/LaTeX cleanup (catches newly exposed NHextbf / extbf / extit etc.)
  s = repairOcrAndLatex(s);

  // 6. Kind-specific cleanup
  if (kind === "stem") {
    // Strip leading question numbering like "12. " or "Question 5: " (but keep "(a) ..." on theory)
    s = s.replace(/^\s*(?:question\s*\d+\s*[:.)\-]?|\d{1,3}\s*[.)])\s+(?=[A-Za-z"'(])/i, "");
    // Strip stray leading punctuation like ".The inductive..." or ",Which..."
    s = s.replace(/^[.,;:]\s*(?=[A-Z])/, "");
  } else if (kind === "option") {
    // Strip redundant leading option label like "A. " or "(B) "
    s = s.replace(/^\s*(?:\([A-E]\)|[A-E][.)])\s+/, "");
  }

  // 7. Normalize horizontal whitespace & newlines
  s = s
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ ]{2,}/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return s;
}

export function normalizeTopicSlug(rawSlug: string, subjectCode: string): string {
  const subjPrefix = subjectCode.toLowerCase().replace(/_/g, "-");
  let slug = (rawSlug ?? "").trim().toLowerCase();
  if (!slug) return `${subjPrefix}/general`;

  let [prefix, ...rest] = slug.split("/");
  let topic = rest.join("/");
  if (!topic) {
    topic = prefix;
    prefix = subjPrefix;
  }

  topic = topic
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");

  if (!topic) return `${prefix}/general`;

  // Trim overlong concatenated slugs cleanly at a hyphen boundary <= 44 chars
  const maxTopicLen = 44;
  if (topic.length > maxTopicLen) {
    const cut = topic.slice(0, maxTopicLen);
    const lastDash = cut.lastIndexOf("-");
    topic = (lastDash >= 12 ? cut.slice(0, lastDash) : cut).replace(/-+$/g, "");
  }

  return `${prefix}/${topic}`;
}

export async function runNormalizeVault(): Promise<{
  questionsCleaned: number;
  slugsCleaned: number;
  quarantinedUnder4Options: number;
}> {
  const qDir = path.resolve("vault/questions");
  const appDir = path.resolve("vault/appearances");
  const fpDir = path.resolve("vault/fingerprints");
  const incQuarantinePath = path.resolve("vault/quarantine/incomplete_options.jsonl");

  const files = (await fs.readdir(qDir)).filter((f) => f.endsWith(".jsonl")).sort();

  let questionsCleaned = 0;
  let slugsCleaned = 0;
  let quarantinedUnder4Options = 0;
  const newlyQuarantined: Array<{
    reason: string;
    quarantinedAt: string;
    question: CanonicalQuestionRecord;
    appearances: AppearanceRecord[];
    fingerprint: QuestionFingerprint | null;
  }> = [];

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
    for (const fp of fingerprints) fpByQ.set(fp.canonicalId, fp);

    const keptQuestions: CanonicalQuestionRecord[] = [];
    const keptIds = new Set<string>();
    const rehashIds = new Set<string>();
    let modified = false;

    for (const q of questions) {
      // Quarantine broken OBJ questions with fewer than 4 options (missing/truncated choices)
      const nonEmptyOpts = (q.options ?? []).filter((o) => (o.textMd ?? "").trim().length > 0);
      if (q.paperType === "OBJ" && nonEmptyOpts.length < 4) {
        quarantinedUnder4Options++;
        newlyQuarantined.push({
          reason: "incomplete_options_lt4",
          quarantinedAt: new Date().toISOString(),
          question: q,
          appearances: appsByQ.get(q.id) ?? [],
          fingerprint: fpByQ.get(q.id) ?? null,
        });
        modified = true;
        continue;
      }

      let textChanged = false;

      const newStem = normalizeQuestionText(q.stemMd ?? "", "stem");
      if (newStem !== (q.stemMd ?? "")) {
        q.stemMd = newStem;
        textChanged = true;
      }

      for (const opt of q.options ?? []) {
        const newOpt = normalizeQuestionText(opt.textMd ?? "", "option");
        if (newOpt !== (opt.textMd ?? "")) {
          opt.textMd = newOpt;
          textChanged = true;
        }
        const normKey = (opt.key ?? "").trim().toUpperCase();
        if (normKey !== opt.key) {
          opt.key = normKey;
          textChanged = true;
        }
      }

      if (q.explanationMd) {
        const newExp = normalizeQuestionText(q.explanationMd, "explanation");
        if (newExp !== q.explanationMd) {
          q.explanationMd = newExp;
          textChanged = true;
        }
      }

      if (textChanged) {
        questionsCleaned++;
        rehashIds.add(q.id);
        modified = true;
      }

      const newSlug = normalizeTopicSlug(q.syllabusTopicSlug ?? "", q.subjectCode);
      if (newSlug !== (q.syllabusTopicSlug ?? "")) {
        q.syllabusTopicSlug = newSlug;
        slugsCleaned++;
        modified = true;
      }

      keptQuestions.push(q);
      keptIds.add(q.id);
    }

    if (modified) {
      await writeJsonl(qPath, keptQuestions);

      const keptApps = appearances.filter((a) => keptIds.has(a.canonicalQuestionId));
      if (keptApps.length !== appearances.length) {
        await writeJsonl(appPath, keptApps);
      }

      const qById = new Map(keptQuestions.map((q) => [q.id, q]));
      const keptFps: QuestionFingerprint[] = [];
      for (const fp of fingerprints) {
        if (!keptIds.has(fp.canonicalId)) continue;
        if (rehashIds.has(fp.canonicalId)) {
          const q = qById.get(fp.canonicalId)!;
          keptFps.push(buildFingerprint(q.id, q.stemMd, q.options, q.verifiedAnswer ?? ""));
        } else {
          keptFps.push(fp);
        }
      }
      await writeJsonl(fpPath, keptFps);
    }
  }

  if (newlyQuarantined.length > 0) {
    const existing = await readJsonl<{
      reason: string;
      quarantinedAt: string;
      question: CanonicalQuestionRecord;
      appearances: AppearanceRecord[];
      fingerprint: QuestionFingerprint | null;
    }>(incQuarantinePath);
    const byId = new Map(existing.map((r) => [r.question.id, r]));
    for (const r of newlyQuarantined) byId.set(r.question.id, r);
    await writeJsonl(incQuarantinePath, Array.from(byId.values()));
  }

  console.log(
    `[NormalizeVault] Cleaned text on ${questionsCleaned.toLocaleString()} Qs, normalized ${slugsCleaned.toLocaleString()} topic slugs, quarantined ${quarantinedUnder4Options} broken <4-option OBJ Qs.`
  );

  return { questionsCleaned, slugsCleaned, quarantinedUnder4Options };
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve("scripts/normalize-vault.ts");
if (isMainModule) {
  runNormalizeVault().catch((err) => {
    console.error("[NormalizeVault] Failed:", err);
    process.exit(1);
  });
}
