import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { PublicTelemetry } from "./lib/types.js";
import { loadRuntimeConfigSync } from "./lib/http.js";

const ISSUE_TITLE = "📊 Exam Vault Autonomous Ingestion Monitor";

async function main() {
  let telemetry: PublicTelemetry;
  try {
    telemetry = JSON.parse(await fs.readFile("docs/telemetry.json", "utf8"));
  } catch {
    return;
  }

  const runtimeCfg = loadRuntimeConfigSync();
  const repo = process.env.GITHUB_REPOSITORY ?? "paulomobude-cell/exam-vault-pipeline";
  const statusBadge =
    telemetry.lastRunStatus === "healthy"
      ? "🟢 HEALTHY"
      : telemetry.lastRunStatus === "continuing"
        ? "🔵 HARVESTING IN PROGRESS (HOURLY AUTO-LOOP)"
        : telemetry.lastRunStatus === "degraded"
          ? "🔴 DEGRADED (SELF-TUNER ADJUSTING NEXT TICK)"
          : "⚪ READY TO HARVEST (HOURLY LOOP ARMED)";

  const markdownBody = `## ${statusBadge}
**Last Heartbeat:** \`${telemetry.updatedAt}\`
**Schedule:** Every 1 Hour (\`0 * * * *\`) + Auto-Tuner (\`scripts/hourly-autotune.ts\`)
**Last Auto-Tune Action:** \`${runtimeCfg.lastTuningAction}\`
**Active Priority Queue:** \`${runtimeCfg.adapterPriorityOrder.join(" -> ")}\` (Delay: \`${runtimeCfg.requestDelayMs}ms\`, Batch: \`${runtimeCfg.maxPagesPerAdapter}p\`, Forced Chromium: \`${runtimeCfg.forcePlaywrightAdapters.join(",") || "none"}\`)

### Vault Totals (Committed in \`vault/\`)
| Metric | Count |
| :--- | ---: |
| **Unique Canonical Questions (\`vault/questions/\`)** | **${telemetry.totals.canonicalQuestions.toLocaleString()}** |
| **With Published Answer Key** | **${telemetry.totals.withAnswerKey.toLocaleString()}** |
| **Total Exam Appearances (\`vault/appearances/\`)** | **${telemetry.totals.totalAppearances.toLocaleString()}** |
| **Duplicate Clones Merged (64-bit SimHash)** | **${telemetry.totals.deduplicatedClonesSaved.toLocaleString()}** |
| **Shared Passages (\`vault/passages/\`)** | **${telemetry.totals.passages.toLocaleString()}** |
| **Downloaded WebP Diagrams (\`vault/assets/\`)** | **${telemetry.totals.diagramAssets.toLocaleString()}** |
| **Portable SQL Batch Files (\`vault/sql-batches/\`)** | **${telemetry.totals.sqlBatchFiles.toLocaleString()}** |

### Appearances by Exam Body
| JAMB | WAEC | NECO | POST-UTME |
| ---: | ---: | ---: | ---: |
| ${(telemetry.byExamBody.JAMB ?? 0).toLocaleString()} | ${(telemetry.byExamBody.WAEC ?? 0).toLocaleString()} | ${(telemetry.byExamBody.NECO ?? 0).toLocaleString()} | ${(telemetry.byExamBody.POST_UTME ?? 0).toLocaleString()} |

### Active Crawl Cursors (\`vault/ledger/cursors.json\`)
| Cursor | Subject | Exam | Next Page | Harvested | Status |
| :--- | :--- | :--- | ---: | ---: | :--- |
${
  (telemetry.cursors ?? []).length === 0
    ? "| _Starts automatically on first workflow run_ | ALL | ALL | 1 | 0 | ready |"
    : telemetry.cursors
        .slice(0, 25)
        .map(
          (c) =>
            `| \`${c.cursorKey}\` | **${c.subjectCode}** | ${c.examBody} | ${c.nextPage} | ${c.totalHarvested.toLocaleString()} | **${c.status}** |`
        )
        .join("\n")
}

---
*Auto-updated every hour using GitHub's built-in \`GITHUB_TOKEN\`.*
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
    } else {
      execFileSync("gh", ["issue", "create", "--repo", repo, "--title", ISSUE_TITLE, "--body-file", bodyFile], {
        stdio: "inherit",
      });
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
