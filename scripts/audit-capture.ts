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

const PASSAGE_REF_REGEX =
  /\b(?:in\s+the\s+passage|according\s+to\s+the\s+passage|read\s+the\s+passage|from\s+the\s+passage|based\s+on\s+the\s+passage|numbered\s+gap|gap\s+\d+|extract\s+above)\b/i;

// Note: `${}^{2}` / `${}_{17}` are valid OCR'd LaTeX nuclear/chemistry notations, not corruption.
const OCR_CORRUPT_REGEX =
  /\*{2,}\s*incomplete\b|\bextbf\{|\bextit\{|\b[a-z]+_[a-z]+_\{\s*\}/i;

// A TeX math span is a $...$ pair (including multi-line \\begin{array} blocks).
// Standalone '$' (currency: $21, L$ 329,600, 'below $ Cash book balance') is not a math delimiter.
const MATH_SPAN_REGEX = /\$[^$]{1,5000}\$/g;
const UNMATCHED_MATH_OPENER_REGEX = /(?<!\\)\$\s*(?:\\[A-Za-z]|\{)/;
const UNMATCHED_MATH_CLOSER_REGEX = /(?:\}|\\[A-Za-z])\s*(?<!\\)\$/;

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

function hasBalancedMathDelimiters(text: string): boolean {
  const nonMathText = text.replace(MATH_SPAN_REGEX, " ");
  if (UNMATCHED_MATH_OPENER_REGEX.test(nonMathText) || UNMATCHED_MATH_CLOSER_REGEX.test(nonMathText)) {
    return false;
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
    if (opts.length < 2) return "incomplete_options";
    // Case-sensitive comparison preserves meaningful genotype (TT/Tt/tt) and
    // phonetic-stress (CAL-cu-la-tor vs cal-cu-LA-tor) distinctions.
    const normOpts = opts.map((o) => o.textMd.replace(/\s+/g, " ").trim());
    const uniqueOpts = new Set(normOpts);
    if (opts.length >= 4 && uniqueOpts.size < 4) return "incomplete_options";
  }

  if (DIAGRAM_REF_REGEX.test(stem)) {
    const hasAsset = (q.assets ?? []).some(
      (a) => a.repoPath && fsSync.existsSync(path.resolve(a.repoPath))
    );
    if (!hasAsset) return "missing_diagram";
  }

  if (PASSAGE_REF_REGEX.test(stem)) {
    const hasPassage = Boolean(q.passageId && knownPassageIds.has(q.passageId));
    if (!hasPassage && stem.length < 220) return "missing_passage";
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
