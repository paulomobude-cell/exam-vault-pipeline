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
  const loopStateLabel = runtimeCfg.continuousLoopEnabled
    ? `ALWAYS-ON SELF-RELAY (${runtimeCfg.loopBreakSeconds}s active break / ${runtimeCfg.idleBreakSeconds}s cooldown break)`
    : "PAUSED (`continuousLoopEnabled: false`)";

  const statusBadge =
    telemetry.lastRunStatus === "healthy"
      ? "🟢 HEALTHY"
      : telemetry.lastRunStatus === "continuing"
        ? "🔵 CONTINUOUS HARVEST LOOP ACTIVE"
        : telemetry.lastRunStatus === "degraded"
          ? "🔴 DEGRADED (AUTO-TUNER RECOVERING NEXT LEG)"
          : "⚪ IDLE";

  const markdownBody = `## ${statusBadge}
**Last Heartbeat:** \`${telemetry.updatedAt}\`
**Continuous Daemon Mode:** \`${loopStateLabel}\`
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

### Subject Breakdown
| Subject | Canonical Qs | With Key | Appearances |
| :--- | ---: | ---: | ---: |
${(telemetry.bySubject ?? [])
  .slice(0, 25)
  .map(
    (s) =>
      `| **${s.subjectCode}** | ${s.canonical.toLocaleString()} | ${s.withAnswerKey.toLocaleString()} | ${s.appearances.toLocaleString()} |`
  )
  .join("\n")}

---
*Auto-updated after every leg via \`GITHUB_TOKEN\`. To pause continuous relay, set \`"continuousLoopEnabled": false\` in \`vault/ledger/runtime-config.json\`.*
`;

  if (process.env.GH_TOKEN) {
    const bodyFile = "/tmp/monitor-issue-body.md";
    await fs.writeFile(bodyFile, markdownBody, "utf8");

    try {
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
    } catch (err) {
      console.warn("[Monitor] Issue update warning:", err);
    }
  }

  // CONTINUOUS SELF-RELAY DAEMON:
  // Only executes inside the main harvester workflow (where MAX_RUNTIME_MINUTES is set), never inside watchdog-monitor.yml
  const isHarvesterJob = process.env.GITHUB_ACTIONS === "true" && Boolean(process.env.MAX_RUNTIME_MINUTES);
  if (isHarvesterJob && process.env.GH_TOKEN && runtimeCfg.continuousLoopEnabled) {
    const hasPendingCursors = (telemetry.cursors ?? []).some(
      (c) => c.status === "active" || c.status === "blocked"
    );
    const lastRunYield = telemetry.recentRuns?.[0]?.itemsFetched ?? 0;

    if (telemetry.lastRunStatus === "continuing" || hasPendingCursors) {
      // Take a 1-min break (60s) when actively pulling items, or a 5-min break (300s) if upstream cursors are cooling down
      const breakSec =
        lastRunYield > 0
          ? Math.max(30, runtimeCfg.loopBreakSeconds)
          : Math.max(60, runtimeCfg.idleBreakSeconds);

      console.log(
        `[ContinuousRelay] Sleeping ${breakSec}s break before auto-dispatching next harvest leg on ${repo}...`
      );
      await new Promise((r) => setTimeout(r, breakSec * 1000));

      try {
        execFileSync("gh", ["workflow", "run", "ingest-exams.yml", "--repo", repo, "--ref", "main"], {
          stdio: "inherit",
        });
        console.log("[ContinuousRelay] Dispatched next continuous leg of ingest-exams.yml!");
      } catch (err) {
        console.warn("[ContinuousRelay] Could not self-dispatch next leg (cron fallback will catch it):", err);
      }
    } else {
      console.log("[ContinuousRelay] All configured cursors reached 100% completion. Entering standby.");
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
