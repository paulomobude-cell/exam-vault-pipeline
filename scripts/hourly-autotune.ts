import fs from "node:fs/promises";
import path from "node:path";
import { loadCursors, loadRunHistory, saveCursors } from "./lib/git-vault.js";
import { isUnproxiedAzureRunner, loadRuntimeConfigSync, RuntimeConfig, USER_AGENT_POOL } from "./lib/http.js";
import { CrawlCursorEntry } from "./lib/types.js";

interface AutotuneEvent {
  timestamp: string;
  changes: string[];
  resultingConfig: RuntimeConfig;
}

const CONFIG_PATH = path.resolve("vault/ledger/runtime-config.json");
const LOG_PATH = path.resolve("vault/ledger/autotune-log.json");

async function main() {
  const cfg = loadRuntimeConfigSync();
  const rawCursors = await loadCursors();
  const runs = await loadRunHistory();
  const changes: string[] = [];
  const nowMs = Date.now();
  const onAzure = isUnproxiedAzureRunner();

  // 1. Compact ledger: purge retired nigerianscholars:* rows and collapse completed gh-tree:<repo>:<file> entries
  const completedTreePrefixes = new Set(
    rawCursors
      .filter((c) => c.cursorKey.startsWith("gh-tree:") && c.cursorKey.endsWith(":__ALL__") && c.status === "completed")
      .map((c) => c.cursorKey.replace(/:__ALL__$/, ""))
  );

  const compacted: CrawlCursorEntry[] = [];
  let removedBloat = 0;

  for (const c of rawCursors) {
    if ((c.source as string) === "nigerian-scholars" || c.cursorKey.startsWith("nigerianscholars:")) {
      removedBloat++;
      continue;
    }
    const matchedTreePrefix = Array.from(completedTreePrefixes).find(
      (pref) => c.cursorKey.startsWith(`${pref}:`) && c.cursorKey !== `${pref}:__ALL__`
    );
    if (matchedTreePrefix) {
      removedBloat++;
      continue;
    }
    compacted.push(c);
  }

  if (removedBloat > 0) {
    changes.push(`Compacted cursor ledger (removed ${removedBloat} completed sub-file / retired entries).`);
  }

  // 2. Smart WAF Backoff & Residential/Proxy Unlock:
  let unlockedReady = 0;
  let quarantinedCount = 0;

  for (const c of compacted) {
    // If running locally on a residential ISP or with CRAWL_PROXY_URL, unlock ASN-quarantined & blocked cursors immediately
    if (!onAzure && (c.status === "asn_quarantined" || c.status === "blocked")) {
      c.status = "active";
      c.consecutiveBlocks = 0;
      c.nextRetryAfter = null;
      c.updatedAt = new Date().toISOString();
      unlockedReady++;
      continue;
    }

    if (c.status === "blocked") {
      const strikes = c.consecutiveBlocks ?? 1;
      // Upgrade persistent zero-yield Azure blocks straight to asn_quarantined so we stop hammering Cloudflare
      if (onAzure && strikes >= 3 && c.totalHarvested === 0) {
        c.status = "asn_quarantined";
        c.nextRetryAfter = new Date(nowMs + 24 * 60 * 60_000).toISOString();
        c.updatedAt = new Date().toISOString();
        quarantinedCount++;
        continue;
      }

      const retryEpoch = c.nextRetryAfter
        ? Date.parse(c.nextRetryAfter)
        : Date.parse(c.updatedAt) + 30 * 60_000;

      if (Number.isFinite(retryEpoch) && nowMs >= retryEpoch) {
        c.status = "active";
        c.updatedAt = new Date().toISOString();
        unlockedReady++;
      }
    } else if (c.status === "asn_quarantined" && c.nextRetryAfter) {
      const retryEpoch = Date.parse(c.nextRetryAfter);
      if (Number.isFinite(retryEpoch) && nowMs >= retryEpoch) {
        c.status = "active";
        c.updatedAt = new Date().toISOString();
        unlockedReady++;
      }
    }
  }

  if (quarantinedCount > 0) {
    changes.push(
      `Moved ${quarantinedCount} datacenter-blocked cursor(s) to 'asn_quarantined' (24h Azure pause; unlocks immediately via local residential run or CRAWL_PROXY_URL).`
    );
  }
  if (unlockedReady > 0) {
    cfg.userAgentIndex = (cfg.userAgentIndex + 1) % USER_AGENT_POOL.length;
    changes.push(`Unlocked ${unlockedReady} cursor(s) whose backoff window expired & rotated UA to #${cfg.userAgentIndex}.`);
  }

  await saveCursors(compacted);

  // 3. Ensure newly added adapters (myschoolgist) and active adapters sit at the front of the queue
  const baseOrder = ["inbox", "github-datasets", "myschoolgist", "passnownow", "assure", "public-classroom"];
  const activeSources = new Set(compacted.filter((c) => c.status === "active").map((c) => c.source));
  const prioritized = [
    ...baseOrder.filter((a) => a === "inbox" || a === "github-datasets" || a === "myschoolgist" || activeSources.has(a as any)),
    ...baseOrder.filter((a) => a !== "inbox" && a !== "github-datasets" && a !== "myschoolgist" && !activeSources.has(a as any)),
  ];

  if (JSON.stringify(prioritized) !== JSON.stringify(cfg.adapterPriorityOrder)) {
    cfg.adapterPriorityOrder = prioritized;
    changes.push(`Updated priority queue to [${prioritized.join(" -> ")}].`);
  }

  void runs;
  cfg.updatedAt = new Date().toISOString();
  cfg.lastTuningAction =
    changes.length > 0 ? changes.join(" | ") : "Smart WAF & cursor audit passed — no noisy retries.";

  await fs.mkdir(path.dirname(CONFIG_PATH), { recursive: true });
  await fs.writeFile(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");

  if (changes.length > 0) {
    let existingLog: AutotuneEvent[] = [];
    try {
      existingLog = JSON.parse(await fs.readFile(LOG_PATH, "utf8"));
    } catch {
      existingLog = [];
    }
    existingLog.unshift({
      timestamp: cfg.updatedAt,
      changes,
      resultingConfig: cfg,
    });
    await fs.writeFile(LOG_PATH, JSON.stringify(existingLog.slice(0, 80), null, 2) + "\n", "utf8");
    console.log(`[Autotune] Applied ${changes.length} adjustment(s):\n - ${changes.join("\n - ")}`);
  }
}

main().catch((err) => {
  console.error("[Autotune] Error:", err);
  process.exit(1);
});
