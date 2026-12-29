import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { PublicTelemetry } from "./lib/types.js";
import { loadProxyHealthLedgerSync, loadRuntimeConfigSync } from "./lib/http.js";
import { getCircuitOpenUntilSync, isHostCircuitOpenSync } from "./lib/waf-circuit.js";

const ISSUE_TITLE = "📊 Exam Vault Autonomous Ingestion Monitor";

async function main() {
  let telemetry: PublicTelemetry;
  try {
    telemetry = JSON.parse(await fs.readFile("docs/telemetry.json", "utf8"));
  } catch {
    return;
  }

  const runtimeCfg = loadRuntimeConfigSync();
  const proxyLedger = loadProxyHealthLedgerSync();
  const repo = process.env.GITHUB_REPOSITORY ?? "paulomobude-cell/exam-vault-pipeline";

  const waybackCircuitOpen = isHostCircuitOpenSync("web.archive.org");
  const waybackRetryIso = getCircuitOpenUntilSync("web.archive.org");

  const allActiveCursors = (telemetry.cursors ?? []).filter((c) => c.status === "active");
  const runnableActiveCursors = allActiveCursors.filter((c) => {
    if (c.cursorKey.startsWith("wayback:") && waybackCircuitOpen) return false;
    return true;
  });
  const blockedCursors = (telemetry.cursors ?? []).filter((c) => c.status === "blocked");
  const quarantinedCursors = (telemetry.cursors ?? []).filter((c) => c.status === "asn_quarantined");

  const nextWakeCandidates = [
    ...blockedCursors.map((c) => c.nextRetryAfter),
    ...quarantinedCursors.map((c) => c.nextRetryAfter),
    waybackRetryIso,
  ]
    .filter((t): t is string => Boolean(t))
    .sort();
  const nextWakeIso = nextWakeCandidates[0];

  const recentRuns = telemetry.recentRuns ?? [];
  const consecutiveZeroYieldRuns = recentRuns.slice(0, 2).length === 2 &&
    recentRuns.slice(0, 2).every((r) => (r.itemsFetched ?? 0) === 0);

  const proxySummaryLine =
    proxyLedger && proxyLedger.poolSize > 0
      ? `\`${proxyLedger.poolSize} live verified proxies\` (\`${proxyLedger.wafPiercerCount ?? 0} WAF-piercers\`, \`${proxyLedger.proxies.filter((p) => p.status === "healthy").length} healthy\`, \`${proxyLedger.proxies.filter((p) => p.status === "degraded").length} degraded\`, \`${proxyLedger.proxies.filter((p) => p.status === "quarantined").length} quarantined\`) — Sources: \`${JSON.stringify(proxyLedger.byProvider ?? {})}\``
      : "`Standby (only hunted when strict-WAF web cursors unlock)`";

  const proxyTableBlock =
    proxyLedger && proxyLedger.proxies.length > 0
      ? `\n### Autonomous Proxy Hunter & Rotator (\`vault/ledger/proxy-health.json\`)\n| Proxy ID | Provider | Tier | Masked Relay | ASN / Network | Status | OK / Reqs | Latency | Last Outcome |\n| :--- | :--- | :--- | :--- | :--- | :--- | ---: | ---: | :--- |\n${proxyLedger.proxies
          .slice(0, 18)
          .map(
            (p) =>
              `| \`${p.proxyId}\` | ${p.provider ?? "auto"} | \`${p.tier ?? "https"}\` | \`${p.maskedEndpoint}\` | ${(p.asnOrg ?? "").slice(0, 26) || "-"} | **${p.status}** | ${p.successes}/${p.totalRequests} | ${p.ewmaLatencyMs}ms | \`${p.lastOutcome}\` |`
          )
          .join("\n")}\n`
      : "";

  const statusBadge =
    telemetry.lastRunStatus === "continuing" && !consecutiveZeroYieldRuns
      ? "🔵 CONTINUOUS HARVEST LOOP ACTIVE"
      : telemetry.lastRunStatus === "standby_cooldown" || consecutiveZeroYieldRuns
        ? `🟡 SMART STANDBY (NEXT WAKE -> ${nextWakeIso ?? "scheduled 30m cron"})`
        : telemetry.lastRunStatus === "degraded"
          ? "🔴 DEGRADED (AUTO-TUNER RECOVERING)"
          : "🟢 HEALTHY";

  const markdownBody = `## ${statusBadge}
**Last Heartbeat:** \`${telemetry.updatedAt}\`
**Autonomous Proxy Hunter:** ${proxySummaryLine}
**Failover Engine:** \`Curated + Paginated GitHub Discovery -> Zero-WAF WP-JSON Portals -> Wayback Archive Fallback\`
**Cursor States:** \`${runnableActiveCursors.length} runnable active\` (\`${allActiveCursors.length} total active\`) · \`${blockedCursors.length} cooling down\` · \`${quarantinedCursors.length} ASN-quarantined\`${waybackCircuitOpen ? ` · \`web.archive.org circuit open until ${waybackRetryIso}\`` : ""}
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
${proxyTableBlock}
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
*Zero-Secret GitHub-Actions Harvester: Discovers open Nigerian exam datasets across GitHub & WP-JSON portals, respects persistent WAF circuit breakers, and chains next run after \`${runtimeCfg.loopBreakSeconds}s\` only while runnable work yields progress.*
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

  const isHarvesterJob = process.env.GITHUB_ACTIONS === "true" && Boolean(process.env.MAX_RUNTIME_MINUTES);
  if (isHarvesterJob && process.env.GH_TOKEN && runtimeCfg.continuousLoopEnabled) {
    const shouldRelay =
      !consecutiveZeroYieldRuns &&
      (runnableActiveCursors.length > 0 || telemetry.lastRunStatus === "continuing");

    if (shouldRelay) {
      const breakSec = Math.max(30, runtimeCfg.loopBreakSeconds);
      console.log(
        `[SmartRelay] ${runnableActiveCursors.length} runnable active cursor(s) ready. Sleeping ${breakSec}s break then dispatching next leg...`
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
      const reason = consecutiveZeroYieldRuns
        ? "2 consecutive zero-yield runs detected"
        : `0 runnable active cursors (${blockedCursors.length} cooling down, ${quarantinedCursors.length} ASN-quarantined${waybackCircuitOpen ? ", web.archive.org circuit open" : ""})`;
      console.log(
        `[SmartStandby] Pausing tight self-relay (${reason}; earliest retry: ${nextWakeIso ?? "next scheduled cron"}).`
      );
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
