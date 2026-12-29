import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { AppearanceRecord, CanonicalQuestionRecord, PassageRecord } from "./lib/types.js";
import { buildAndWritePublicTelemetry } from "./3-build-telemetry.js";

export type CaptureAuditStatus =
  | "capture_verified"
  | "missing_diagram"
  | "missing_passage"
  | "ocr_corrupted"
  | "incomplete_options";

export interface CaptureAuditSummary {
  auditedAt: string;
  totalCanonicalQuestions: number;
  captureVerified: number;
  missingDiagram: number;
  missingPassage: number;
  ocrCorrupted: number;
  incompleteOptions: number;
  bySubject: Array<{
    subjectCode: string;
    total: number;
    captureVerified: number;
    missingDiagram: number;
    missingPassage: number;
    ocrCorrupted: number;
    incompleteOptions: number;
  }>;
}

const DIAGRAM_REF_REGEX =
  /\b(?:diagram|figure|fig\.?|graph|chart|circuit|map|sketch|illustration|micrograph|histogram|waveform|spectrum|vector\s+diagram)\b.*\b(?:above|below|shown|illustrated|drawn|depicted|given)\b|\b(?:above|below)\s+(?:illustrates|shows|depicts|represents)\b|\blabelled\s+(?:I|II|III|IV|V|P|Q|R|S|X|Y|Z)\b/i;

const EXPLICIT_VISUAL_WORD_REGEX =
  /\b(?:diagram|figure|fig\.?|graph|chart|circuit|map|sketch|illustration|micrograph|histogram|waveform|spectrum|vector\s+diagram)\b/i;

const INLINE_TEXT_REF_REGEX =
  /\b(?:equation|reaction|sentence|statement|expression|verse|lines?|passage|extract)\s+(?:above|below)\s+(?:illustrates|shows|depicts|represents)\b/i;

const INLINE_TABLE_REF_REGEX =
  /\btable\s+(?:above|below)\s+(?:illustrates|shows|depicts|represents)\b/i;

const ART_FIGURE_DRAWING_REGEX = /\bthe\s+figure\s+must\s+be\s+drawn\b/i;

const PASSAGE_REF_REGEX =
  /\b(?:in\s+the\s+passage(?!\s+of\s+(?:a|the)\s+bill)|according\s+to\s+the\s+passage|read\s+the\s+passage|as\s+used\s+in\s+the\s+passage|numbered\s+gap|gap\s+\d+|extract\s+above)\b/i;

const OCR_CORRUPT_REGEX =
  /\*{2,}\s*incomplete\b|\bextbf\{|\bextit\{|\$\{\}\^|\b[a-z]+_[a-z]+_\{\s*\}/i;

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

function stripCurrencyDollars(text: string): string {
  return text
    .replace(/\(\$(?:m|bn|k|million|billion)?\)/gi, "(USD)")
    .replace(/\b(?:US|CA|AU|NZ|HK|S)\$/gi, "USD")
    .replace(/\b(?:Price|Cost|Revenue|Income|Amount|\(TR\)|\(TC\)|\(AR\)|\(MR\))\s*\$/gi, "USD")
    .replace(/(?<!\\)\$\s*\d[\d,]*(?:\.\d{1,2})?(?=\s|$|[.,;:!?)\]]|per\b|m\b|k\b)/gi, "USD")
    .replace(/(?<!\\)\$\s*(?:million|billion|thousand)\b/gi, "USD");
}

function hasBalancedMathDelimiters(text: string): boolean {
  const rawDollars = (text.match(/(?<!\\)\$/g) ?? []).length;
  if (rawDollars % 2 !== 0) {
    const mathDollars = (stripCurrencyDollars(text).match(/(?<!\\)\$/g) ?? []).length;
    if (mathDollars % 2 !== 0) return false;
  }
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{" && text[i - 1] !== "\\") depth++;
    else if (text[i] === "}" && text[i - 1] !== "\\") {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function hasInlineTableData(stem: string): boolean {
  const digitGroups = stem.match(/\b\d+(?:\.\d+)?%?\b/g) ?? [];
  return digitGroups.length >= 6 && (stem.includes("\n") || stem.length >= 160);
}

function hasInlineShortPoemOrExtract(stem: string): boolean {
  const lines = stem
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length >= 3 && stem.length >= 100;
}

const SELF_CONTAINED_LEXIS_SENTENCE_REGEX =
  /\bnearest\s+in\s+meaning\s+to\s+the\s+underlined\s+word\b[\s\S]*\.\s+[A-Z][\w'’,-]+(?:\s+[\w'’,-]+){4,}/i;

export function classifyQuestionCapture(
  q: CanonicalQuestionRecord,
  knownPassageIds: Set<string>
): CaptureAuditStatus {
  const stem = (q.stemMd ?? "").trim();
  const opts = (q.options ?? []).filter((o) => (o.textMd ?? "").trim().length > 0);
  const combined = `${stem} ${opts.map((o) => o.textMd).join(" ")}`;

  if (stem.length < 6 || OCR_CORRUPT_REGEX.test(combined) || !hasBalancedMathDelimiters(combined)) {
    return "ocr_corrupted";
  }

  if (q.paperType === "OBJ") {
    if (opts.length < 4) return "incomplete_options";
    // Case-sensitive uniqueness preserves valid Biology genotypes (TT/Tt/tt) and English stress options (PHO-to/Pho-TO).
    const normOpts = opts.map((o) => o.textMd.replace(/\s+/g, " ").trim());
    const uniqueOpts = new Set(normOpts);
    if (opts.length >= 4 && uniqueOpts.size <= 2) return "incomplete_options";
  }

  if (DIAGRAM_REF_REGEX.test(stem) && !ART_FIGURE_DRAWING_REGEX.test(stem)) {
    const isInlineTextOnly =
      !EXPLICIT_VISUAL_WORD_REGEX.test(stem) &&
      (INLINE_TEXT_REF_REGEX.test(stem) || (INLINE_TABLE_REF_REGEX.test(stem) && hasInlineTableData(stem)));
    if (!isInlineTextOnly) {
      const hasAsset = (q.assets ?? []).some(
        (a) => a.repoPath && fsSync.existsSync(path.resolve(a.repoPath))
      );
      if (!hasAsset) return "missing_diagram";
    }
  }

  if (PASSAGE_REF_REGEX.test(stem)) {
    const hasPassage = Boolean(q.passageId && knownPassageIds.has(q.passageId));
    const hasInline =
      stem.length >= 220 ||
      (q.subjectCode === "LIT" && hasInlineShortPoemOrExtract(stem)) ||
      SELF_CONTAINED_LEXIS_SENTENCE_REGEX.test(stem);
    if (!hasPassage && !hasInline) return "missing_passage";
  }

  return "capture_verified";
}

export async function runCaptureAudit(): Promise<CaptureAuditSummary> {
  const passages = await readJsonl<PassageRecord>(path.resolve("vault/passages/MULTI-001.jsonl"));
  const knownPassageIds = new Set<string>();
  const pasDir = path.resolve("vault/passages");
  if (fsSync.existsSync(pasDir)) {
    for (const f of (await fs.readdir(pasDir)).filter((x) => x.endsWith(".jsonl"))) {
      for (const p of await readJsonl<PassageRecord>(path.join(pasDir, f))) {
        knownPassageIds.add(p.id);
      }
    }
  }
  void passages;

  const qDir = path.resolve("vault/questions");
  const files = fsSync.existsSync(qDir)
    ? (await fs.readdir(qDir)).filter((f) => f.endsWith(".jsonl")).sort()
    : [];

  const bySubjMap = new Map<
    string,
    {
      subjectCode: string;
      total: number;
      captureVerified: number;
      missingDiagram: number;
      missingPassage: number;
      ocrCorrupted: number;
      incompleteOptions: number;
    }
  >();

  let totalCanonicalQuestions = 0;
  let captureVerified = 0;
  let missingDiagram = 0;
  let missingPassage = 0;
  let ocrCorrupted = 0;
  let incompleteOptions = 0;

  for (const file of files) {
    const questions = await readJsonl<CanonicalQuestionRecord>(path.join(qDir, file));
    for (const q of questions) {
      totalCanonicalQuestions++;
      const status = classifyQuestionCapture(q, knownPassageIds);
      const row = bySubjMap.get(q.subjectCode) ?? {
        subjectCode: q.subjectCode,
        total: 0,
        captureVerified: 0,
        missingDiagram: 0,
        missingPassage: 0,
        ocrCorrupted: 0,
        incompleteOptions: 0,
      };
      row.total++;
      if (status === "capture_verified") {
        captureVerified++;
        row.captureVerified++;
      } else if (status === "missing_diagram") {
        missingDiagram++;
        row.missingDiagram++;
      } else if (status === "missing_passage") {
        missingPassage++;
        row.missingPassage++;
      } else if (status === "ocr_corrupted") {
        ocrCorrupted++;
        row.ocrCorrupted++;
      } else {
        incompleteOptions++;
        row.incompleteOptions++;
      }
      bySubjMap.set(q.subjectCode, row);
    }
  }

  const bySubject = Array.from(bySubjMap.values()).sort((a, b) => b.total - a.total);
  const summary: CaptureAuditSummary = {
    auditedAt: new Date().toISOString(),
    totalCanonicalQuestions,
    captureVerified,
    missingDiagram,
    missingPassage,
    ocrCorrupted,
    incompleteOptions,
    bySubject,
  };

  await fs.mkdir(path.resolve("docs"), { recursive: true });
  await fs.writeFile(path.resolve("docs/capture-audit.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");

  const md = `# 🔎 Capture Completeness Audit (Answer-Key Agnostic)

* **Audited At:** \`${summary.auditedAt}\`
* **Policy:** Answer keys and explanations are **not** required. Questions are audited strictly on stem integrity, option completeness, OCR health, and attached diagram/passage presence.

## Summary
| Metric | Count |
| :--- | ---: |
| **Total Canonical Questions** | **${totalCanonicalQuestions.toLocaleString()}** |
| **Capture Verified (Self-Contained)** | **${captureVerified.toLocaleString()}** |
| **Missing Diagram (needs WebP asset)** | ${missingDiagram.toLocaleString()} |
| **Missing Passage (needs context)** | ${missingPassage.toLocaleString()} |
| **OCR Corrupted** | ${ocrCorrupted.toLocaleString()} |
| **Incomplete Options** | ${incompleteOptions.toLocaleString()} |

## By Subject
| Subject | Total | Capture Verified | Missing Diagram | Missing Passage | OCR Corrupted | Incomplete Options |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
${bySubject
  .map(
    (s) =>
      `| **${s.subjectCode}** | ${s.total.toLocaleString()} | ${s.captureVerified.toLocaleString()} | ${s.missingDiagram.toLocaleString()} | ${s.missingPassage.toLocaleString()} | ${s.ocrCorrupted.toLocaleString()} | ${s.incompleteOptions.toLocaleString()} |`
  )
  .join("\n")}
`;

  await fs.writeFile(path.resolve("VAULT_AUDIT.md"), md, "utf8");
  console.log(
    `[CaptureAudit] ${captureVerified.toLocaleString()}/${totalCanonicalQuestions.toLocaleString()} capture_verified (missing_diagram=${missingDiagram}, missing_passage=${missingPassage}, ocr_corrupted=${ocrCorrupted}, incomplete_options=${incompleteOptions})`
  );
  return summary;
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve("scripts/audit-capture.ts");
if (isMainModule) {
  runCaptureAudit()
    .then(() => buildAndWritePublicTelemetry("healthy", "audit-capture"))
    .catch((err) => {
      console.error("[CaptureAudit] Failed:", err);
      process.exit(1);
    });
}
