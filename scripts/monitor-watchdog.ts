import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { PublicTelemetry } from "./lib/types.js";

const ISSUE_TITLE = "📊 Exam Vault Autonomous Ingestion Monitor";

async function main() {
  let telemetry: PublicTelemetry;
  try {
    telemetry = JSON.parse(await fs.readFile("docs/telemetry.json", "utf8"));
  } catch {
    console.log("No docs/telemetry.json found yet.");
    return;
  }

  const repo = process.env.GITHUB_REPOSITORY ?? "paulomobude-cell/exam-vault-pipeline";
  const pagesUrl = `https://${repo.split("/")[0]}.github.io/${repo.split("/")[1]}/`;

  const statusBadge =
    telemetry.lastRunStatus === "healthy"
      ? "🟢 HEALTHY"
      : telemetry.lastRunStatus === "continuing"
        ? "🔵 AUTO-CONTINUING MULTI-PART COMPENDIUM"
        : telemetry.lastRunStatus === "degraded"
          ? "🔴 DEGRADED (CHECK FAILED ACTION RUN)"
          : "⚪ IDLE (WAITING FOR PDF IN `inbox/` OR `raw-scans` RELEASE)";

  const markdownBody = `## ${statusBadge}
**Last Heartbeat:** \`${telemetry.updatedAt}\`
**Live GitHub Pages Dashboard:** [${pagesUrl}](${pagesUrl})
**Architecture:** 100% GitHub-Native (Zero R2 / Zero External Cloud Storage)

### Vault Totals (Committed in \`vault/\`)
| Metric | Count |
| :--- | ---: |
| **Unique Canonical Questions (\`vault/questions/\`)** | **${telemetry.totals.canonicalQuestions.toLocaleString()}** |
| **Python + LLM Verified Keys** | **${telemetry.totals.verifiedQuestions.toLocaleString()}** |
| **Total Exam Appearances (\`vault/appearances/\`)** | **${telemetry.totals.totalAppearances.toLocaleString()}** |
| **Duplicate Clones Merged (\`vault/vectors/\`)** | **${telemetry.totals.deduplicatedClonesSaved.toLocaleString()}** |
| **Shared Passages (\`vault/passages/\`)** | **${telemetry.totals.passages.toLocaleString()}** |
| **Cropped WebP Diagrams (\`vault/assets/\`)** | **${telemetry.totals.diagramAssets.toLocaleString()}** |
| **Quarantined Key Conflicts (\`vault/quarantine/\`)** | **${telemetry.totals.quarantinedConflicts.toLocaleString()}** |
| **Portable SQL Batch Files (\`vault/sql-batches/\`)** | **${telemetry.totals.sqlBatchFiles.toLocaleString()}** |

### Appearances by Exam Body
| JAMB | WAEC | NECO | POST-UTME |
| ---: | ---: | ---: | ---: |
| ${(telemetry.byExamBody.JAMB ?? 0).toLocaleString()} | ${(telemetry.byExamBody.WAEC ?? 0).toLocaleString()} | ${(telemetry.byExamBody.NECO ?? 0).toLocaleString()} | ${(telemetry.byExamBody.POST_UTME ?? 0).toLocaleString()} |

### Booklet Queue & Checkpoints
| Booklet ID | Exam | Subject | Audited Pages | Status | Updated |
| :--- | :--- | :--- | :--- | :--- | :--- |
${
  telemetry.booklets.length === 0
    ? "| _Drop a PDF in \`inbox/\` to start_ | - | - | 0/0 | idle | - |"
    : telemetry.booklets
        .slice(0, 20)
        .map(
          (b) =>
            `| \`${b.bookId}\` | ${b.examBody}${b.institutionCode ? ` (${b.institutionCode})` : ""} | **${b.subjectCode}** | ${b.pagesAudited}/${b.totalPages} | **${b.status}** | ${b.updatedAt} |`
        )
        .join("\n")
}

---
*Auto-updated after every ingestion run via GitHub Actions (\`GITHUB_TOKEN\`).*
`;

  if (process.env.GH_TOKEN) {
    const bodyFile = "/tmp/monitor-issue-body.md";
    await fs.writeFile(bodyFile, markdownBody, "utf8");

    const existingJson = execFileSync(
      "gh",
      ["issue", "list", "--repo", repo, "--state", "open", "--search", `"${ISSUE_TITLE}" in:title`, "--json", "number,title"],
      { encoding: "utf8" }
    );
    const issues = JSON.parse(existingJson) as Array<{ number: number; title: string }>;
    const match = issues.find((i) => i.title === ISSUE_TITLE);

    if (match) {
      execFileSync("gh", ["issue", "edit", String(match.number), "--repo", repo, "--body-file", bodyFile], {
        stdio: "inherit",
      });
      console.log(`[Monitor] Updated live Issue #${match.number}`);
    } else {
      execFileSync("gh", ["issue", "create", "--repo", repo, "--title", ISSUE_TITLE, "--body-file", bodyFile], {
        stdio: "inherit",
      });
      console.log(`[Monitor] Created live monitor Issue`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
