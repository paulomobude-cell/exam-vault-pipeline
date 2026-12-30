import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import {
  AppearanceRecord,
  CanonicalQuestionRecord,
  PassageRecord,
  PublicTelemetry,
} from "./lib/types.js";
import { forEachJsonlInDir, loadCursors, loadRunHistory } from "./lib/git-vault.js";

export async function buildAndWritePublicTelemetry(
  status: PublicTelemetry["lastRunStatus"] = "healthy",
  lastSource: string | null = null
): Promise<PublicTelemetry> {
  const cursors = await loadCursors();
  const recentRuns = await loadRunHistory();

  const sqlDir = path.resolve("vault/sql-batches");
  const sqlBatchFiles = fsSync.existsSync(sqlDir)
    ? (await fs.readdir(sqlDir)).filter((f) => f.endsWith(".sql")).length
    : 0;

  let totalQuestions = 0;
  let withAnswerKey = 0;
  let missingKey = 0;
  let diagramAssets = 0;

  const subjectMap = new Map<
    string,
    { subjectCode: string; canonical: number; withAnswerKey: number; keyConflicts: number; appearances: number }
  >();

  // Stream every shard instead of loading millions of JSON records at once.
  // At 1.3M+ canonical questions the in-memory arrays pushed Node past its heap limit.
  await forEachJsonlInDir<CanonicalQuestionRecord>("questions", undefined, (q) => {
    totalQuestions++;
    const hasKey = Boolean(q.verifiedAnswer && q.verifiedAnswer.trim().length > 0);
    if (hasKey) withAnswerKey++;
    else missingKey++;
    diagramAssets += q.assets?.length ?? 0;

    const cur = subjectMap.get(q.subjectCode) ?? {
      subjectCode: q.subjectCode,
      canonical: 0,
      withAnswerKey: 0,
      keyConflicts: 0,
      appearances: 0,
    };
    cur.canonical++;
    if (hasKey) cur.withAnswerKey++;
    subjectMap.set(q.subjectCode, cur);
  });

  const byExamBody: Record<string, number> = { JAMB: 0, WAEC: 0, NECO: 0, POST_UTME: 0 };
  let totalAppearances = 0;
  await forEachJsonlInDir<AppearanceRecord>("appearances", undefined, (ap) => {
    totalAppearances++;
    byExamBody[ap.examBody] = (byExamBody[ap.examBody] ?? 0) + 1;
    const cur = subjectMap.get(ap.subjectCode);
    if (cur) cur.appearances++;
  });

  let totalPassages = 0;
  await forEachJsonlInDir<PassageRecord>("passages", undefined, () => {
    totalPassages++;
  });

  const totalKeyConflicts = recentRuns.reduce((acc, r) => acc + (r.keyConflicts ?? 0), 0);
  const bySubject = Array.from(subjectMap.values()).sort((a, b) => b.appearances - a.appearances);

  const telemetry: PublicTelemetry = {
    updatedAt: new Date().toISOString(),
    lastRunStatus: status,
    lastSource,
    totals: {
      canonicalQuestions: totalQuestions,
      withAnswerKey,
      keyConflicts: totalKeyConflicts,
      missingKey,
      totalAppearances,
      deduplicatedClonesSaved: Math.max(0, totalAppearances - totalQuestions),
      passages: totalPassages,
      diagramAssets,
      sqlBatchFiles,
    },
    byExamBody,
    bySubject,
    cursors,
    recentRuns: recentRuns.slice(0, 25),
  };

  await fs.mkdir("docs", { recursive: true });
  await fs.writeFile("docs/telemetry.json", JSON.stringify(telemetry, null, 2) + "\n", "utf8");

  const reportMd = `# 📊 Live Exam Vault Harvester Report (Zero-AI / Zero-API-Key)

* **Harvester Status:** \`${status.toUpperCase()}\`
* **Last Heartbeat:** \`${telemetry.updatedAt}\`
* **Engine:** 100% Deterministic Web + Open-Dataset Harvester & 64-Bit SimHash Deduplicator (Zero Gemini/OpenAI Keys, Zero R2/Cloudflare)

## Vault Totals
| Metric | Count |
| :--- | ---: |
| **Unique Canonical Questions (\`vault/questions/\`)** | **${telemetry.totals.canonicalQuestions.toLocaleString()}** |
| **Questions with Published Answer Key** | **${telemetry.totals.withAnswerKey.toLocaleString()}** |
| **Total Exam Appearances Linked (\`vault/appearances/\`)** | **${telemetry.totals.totalAppearances.toLocaleString()}** |
| **Duplicate Clones Merged (\`vault/fingerprints/\`)** | **${telemetry.totals.deduplicatedClonesSaved.toLocaleString()}** |
| **Shared Passages (\`vault/passages/\`)** | **${telemetry.totals.passages.toLocaleString()}** |
| **Downloaded WebP Diagrams (\`vault/assets/\`)** | **${telemetry.totals.diagramAssets.toLocaleString()}** |
| **Portable SQL Batch Files (\`vault/sql-batches/\`)** | **${telemetry.totals.sqlBatchFiles.toLocaleString()}** |

## Appearances by Exam Body
${(() => {
  const coreOrder = ["JAMB", "WAEC", "NECO", "POST_UTME", "BECE"];
  const extraBodies = Object.keys(byExamBody)
    .filter((k) => !coreOrder.includes(k) && (byExamBody[k] ?? 0) > 0)
    .sort((a, b) => (byExamBody[b] ?? 0) - (byExamBody[a] ?? 0));
  const cols = [...coreOrder.filter((k) => k !== "BECE" || (byExamBody[k] ?? 0) > 0), ...extraBodies];
  const header = `| ${cols.map((c) => c.replace("_", "-")).join(" | ")} |`;
  const sep = `| ${cols.map(() => "---:").join(" | ")} |`;
  const vals = `| ${cols.map((c) => (byExamBody[c] ?? 0).toLocaleString()).join(" | ")} |`;
  return `${header}\n${sep}\n${vals}`;
})()}

## Subject Inventory
| Subject | Canonical Qs | With Answer Key | Total Appearances |
| :--- | ---: | ---: | ---: |
${
  bySubject.length === 0
    ? "| _Pending first harvest run_ | 0 | 0 | 0 |"
    : bySubject
        .map(
          (s) =>
            `| **${s.subjectCode}** | ${s.canonical.toLocaleString()} | ${s.withAnswerKey.toLocaleString()} | ${s.appearances.toLocaleString()} |`
        )
        .join("\n")
}
`;

  await fs.writeFile("VAULT_REPORT.md", reportMd, "utf8");
  return telemetry;
}
