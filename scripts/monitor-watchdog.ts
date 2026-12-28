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

  const activeCursors = (telemetry.cursors ?? []).filter((c) => c.status === "active");
  const blockedCursors = (telemetry.cursors ?? []).filter((c) => c.status === "blocked");
  const quarantinedCursors = (telemetry.cursors ?? []).filter((c) => c.status === "asn_quarantined");

  const nextWakeIso = [...blockedCursors, ...quarantinedCursors]
    .map((c) => c.nextRetryAfter)
    .filter((t): t is string => Boolean(t))
    .sort()[0];

  const statusBadge =
    telemetry.lastRunStatus === "continuing"
      ? "🔵 CONTINUOUS HARVEST LOOP ACTIVE"
      : telemetry.lastRunStatus === "standby_cooldown"
        ? `🟡 SMART STANDBY (WAITING FOR WAF COOLDOWN -> ${nextWakeIso ?? "scheduled"})`
        : telemetry.lastRunStatus === "degraded"
          ? "🔴 DEGRADED (AUTO-TUNER RECOVERING)"
          : "🟢 HEALTHY";

  const markdownBody = `## ${statusBadge}
**Last Heartbeat:** \`${telemetry.updatedAt}\`
**Smart WAF Engine:** \`2-Strike Host Circuit Breaker + Exponential Backoff + Azure ASN Quarantine\`
**Cursor States:** \`${activeCursors.length} active\` · \`${blockedCursors.length} cooling down\` · \`${quarantinedCursors.length} ASN-quarantined (need residential IP or CRAWL_PROXY_URL)\`
**Last Auto-Tune Action:** \`${runtimeCfg.lastTuningAction}\`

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
  .slice(0, 28)
  .map(
    (s) =>
      `| **${s.subjectCode}** | ${s.canonical.toLocaleString()} | ${s.withAnswerKey.toLocaleString()} | ${s.appearances.toLocaleString()} |`
  )
  .join("\n")}

---
*Smart Self-Relay: Chains next run after \`${runtimeCfg.loopBreakSeconds}s\` ONLY while \`active\` cursors exist; automatically enters quiet standby when remaining cursors are waiting on WAF backoff timers.*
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

  // SMART CONTINUOUS SELF-RELAY:
  // Only self-dispatch immediately after 60s break if there are ACTUALLY runnable ('active') cursors!
  // Never spin-loop on 'blocked' or 'asn_quarantined' cursors whose nextRetryAfter hasn't arrived yet.
  const isHarvesterJob = process.env.GITHUB_ACTIONS === "true" && Boolean(process.env.MAX_RUNTIME_MINUTES);
  if (isHarvesterJob && process.env.GH_TOKEN && runtimeCfg.continuousLoopEnabled) {
    if (activeCursors.length > 0 || telemetry.lastRunStatus === "continuing") {
      const breakSec = Math.max(30, runtimeCfg.loopBreakSeconds);
      console.log(
        `[SmartRelay] ${activeCursors.length} active cursor(s) ready. Sleeping ${breakSec}s break then dispatching next leg...`
      );
      await new Promise((r) => setTimeout(r, breakSec * 1000));

      try {
        execFileSync("gh", ["workflow", "run", "ingest-exams.yml", "--repo", repo, "--ref", "main"], {
          stdio: "inherit",
        });
      } catch (err) {
        console.warn("[SmartRelay] Dispatch warning:", err);
      }
    } else {
      console.log(
        `[SmartStandby] 0 runnable 'active' cursors right now (${blockedCursors.length} cooling down, ${quarantinedCursors.length} ASN-quarantined; earliest retry: ${nextWakeIso ?? "none"}). Entering quiet standby until timer expires.`
      );
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
