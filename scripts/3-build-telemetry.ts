import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import {
  AppearanceRecord,
  CanonicalQuestionRecord,
  PassageRecord,
  PublicTelemetry,
} from "./lib/types.js";
import { loadBookletLedger, loadRunHistory, readAllJsonlInDir } from "./lib/git-vault.js";

export async function buildAndWritePublicTelemetry(
  status: PublicTelemetry["lastRunStatus"] = "healthy",
  lastBookId: string | null = null
): Promise<PublicTelemetry> {
  const verifiedOrUnverified = await readAllJsonlInDir<CanonicalQuestionRecord>("questions");
  const quarantinedList = await readAllJsonlInDir<CanonicalQuestionRecord>("quarantine");
  const allQuestions = [...verifiedOrUnverified, ...quarantinedList];

  const passages = await readAllJsonlInDir<PassageRecord>("passages");
  const appearances = await readAllJsonlInDir<AppearanceRecord>("appearances");
  const booklets = await loadBookletLedger();
  const recentRuns = await loadRunHistory();

  const sqlDir = path.resolve("vault/sql-batches");
  const sqlBatchFiles = fsSync.existsSync(sqlDir)
    ? (await fs.readdir(sqlDir)).filter((f) => f.endsWith(".sql")).length
    : 0;

  let verifiedCount = 0;
  let unverifiedCount = 0;
  let diagramAssets = 0;

  const subjectMap = new Map<
    string,
    { subjectCode: string; canonical: number; verified: number; quarantined: number; appearances: number }
  >();

  for (const q of allQuestions) {
    if (q.keyStatus === "verified") verifiedCount++;
    else if (q.keyStatus === "unverified") unverifiedCount++;
    diagramAssets += q.assets?.length ?? 0;

    const cur = subjectMap.get(q.subjectCode) ?? {
      subjectCode: q.subjectCode,
      canonical: 0,
      verified: 0,
      quarantined: 0,
      appearances: 0,
    };
    cur.canonical++;
    if (q.keyStatus === "verified") cur.verified++;
    if (q.keyStatus === "conflict_quarantined") cur.quarantined++;
    subjectMap.set(q.subjectCode, cur);
  }

  const byExamBody: Record<string, number> = { JAMB: 0, WAEC: 0, NECO: 0, POST_UTME: 0 };
  for (const ap of appearances) {
    byExamBody[ap.examBody] = (byExamBody[ap.examBody] ?? 0) + 1;
    const cur = subjectMap.get(ap.subjectCode);
    if (cur) cur.appearances++;
  }

  const bySubject = Array.from(subjectMap.values()).sort((a, b) => b.appearances - a.appearances);

  const telemetry: PublicTelemetry = {
    updatedAt: new Date().toISOString(),
    lastRunStatus: status,
    lastBookId,
    totals: {
      canonicalQuestions: allQuestions.length,
      verifiedQuestions: verifiedCount,
      quarantinedConflicts: quarantinedList.length,
      unverifiedQuestions: unverifiedCount,
      totalAppearances: appearances.length,
      deduplicatedClonesSaved: Math.max(0, appearances.length - allQuestions.length),
      passages: passages.length,
      diagramAssets,
      sqlBatchFiles,
    },
    byExamBody,
    bySubject,
    booklets,
    recentRuns: recentRuns.slice(0, 25),
  };

  await fs.mkdir("docs", { recursive: true });
  await fs.writeFile("docs/telemetry.json", JSON.stringify(telemetry, null, 2) + "\n", "utf8");

  // Also write a live root Markdown report readable right on the GitHub repo home screen
  const reportMd = `# 📊 Live Exam Vault Ingestion Report

* **Pipeline Status:** \`${status.toUpperCase()}\`
* **Last Heartbeat:** \`${telemetry.updatedAt}\`
* **Storage Backend:** 100% GitHub-Native (\`vault/\` sharded JSONL + Int8 vectors + WebP diagrams + \`.sql\` batches + GitHub Releases PDF archive)

## Vault Totals
| Metric | Count |
| :--- | ---: |
| **Unique Canonical Questions** | **${telemetry.totals.canonicalQuestions.toLocaleString()}** |
| **Python + LLM Verified Keys** | **${telemetry.totals.verifiedQuestions.toLocaleString()}** |
| **Total Exam Appearances Linked** | **${telemetry.totals.totalAppearances.toLocaleString()}** |
| **Duplicate Clones Merged** | **${telemetry.totals.deduplicatedClonesSaved.toLocaleString()}** |
| **Shared Passages** | **${telemetry.totals.passages.toLocaleString()}** |
| **Cropped WebP Diagrams (\`vault/assets/\`)** | **${telemetry.totals.diagramAssets.toLocaleString()}** |
| **Quarantined Key Conflicts (\`vault/quarantine/\`)** | **${telemetry.totals.quarantinedConflicts.toLocaleString()}** |
| **Portable SQL Batch Files (\`vault/sql-batches/\`)** | **${telemetry.totals.sqlBatchFiles.toLocaleString()}** |

## Appearances by Exam Body
| JAMB | WAEC | NECO | POST-UTME |
| ---: | ---: | ---: | ---: |
| ${(byExamBody.JAMB ?? 0).toLocaleString()} | ${(byExamBody.WAEC ?? 0).toLocaleString()} | ${(byExamBody.NECO ?? 0).toLocaleString()} | ${(byExamBody.POST_UTME ?? 0).toLocaleString()} |

## Active & Completed Booklets
| Booklet ID | Exam | Subject | Audited Pages | Status | Updated |
| :--- | :--- | :--- | :--- | :--- | :--- |
${
  booklets.length === 0
    ? "| _Awaiting first PDF in \`inbox/\`_ | - | - | 0/0 | idle | - |"
    : booklets
        .slice(0, 30)
        .map(
          (b) =>
            `| \`${b.bookId}\` | ${b.examBody}${b.institutionCode ? ` (${b.institutionCode})` : ""} | **${b.subjectCode}** | ${b.pagesAudited}/${b.totalPages} | **${b.status}** | ${b.updatedAt} |`
        )
        .join("\n")
}
`;

  await fs.writeFile("VAULT_REPORT.md", reportMd, "utf8");
  return telemetry;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  buildAndWritePublicTelemetry("idle", null).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
