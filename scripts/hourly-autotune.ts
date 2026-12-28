import fs from "node:fs/promises";
import path from "node:path";
import { loadCursors, loadRunHistory, saveCursors } from "./lib/git-vault.js";
import {
  hasConfiguredProxyPool,
  isUnproxiedAzureRunner,
  loadRuntimeConfigSync,
  proxyPoolManager,
  RuntimeConfig,
  USER_AGENT_POOL,
} from "./lib/http.js";
import { huntAndValidateFreeProxies } from "./lib/proxy-hunter.js";
import { CrawlCursorEntry } from "./lib/types.js";
import { ensureVaultSanitized } from "./clean-vault.js";

interface AutotuneEvent {
  timestamp: string;
  changes: string[];
  resultingConfig: RuntimeConfig;
}

const CONFIG_PATH = path.resolve("vault/ledger/runtime-config.json");
const LOG_PATH = path.resolve("vault/ledger/autotune-log.json");
const PROXY_HUNTER_BOOTSTRAP_REV = "3.8.0-positive-dom-proof";

async function main() {
  // 0. Sanitize blank-option/incomplete Qs, reroute BIO->PHY, link sam-oye WebP diagrams & rebuild SQL batches
  const cleanStats = await ensureVaultSanitized({ force: false, updateTelemetry: false });

  const preCfg = loadRuntimeConfigSync();
  const isFirstV38Boot = preCfg.proxyHunterBootstrapRev !== PROXY_HUNTER_BOOTSTRAP_REV;
  if (isFirstV38Boot) {
    // Wipe previous proxy-health ledger containing captive HTTP-200 relays (e.g. hunt_13e924d8)
    proxyPoolManager.resetPoisonedHistorySync();
  }

  const hunted = await huntAndValidateFreeProxies({ forceRefresh: isFirstV38Boot });
  proxyPoolManager.reloadFromSources();
  proxyPoolManager.flushToDiskSync();

  const cfg = loadRuntimeConfigSync();
  const rawCursors = await loadCursors();
  const runs = await loadRunHistory();
  const changes: string[] = [];
  const nowMs = Date.now();
  const hasProxies = hasConfiguredProxyPool();
  const onUnproxiedAzure = isUnproxiedAzureRunner();

  if (cleanStats.ran) {
    changes.push(
      `Sanitized v3.8 (${cleanStats.reroutedBioToPhy} BIO->PHY rerouted, -${cleanStats.purgedQuestions} blank-option/incomplete Qs, +${cleanStats.diagramsLinked} WebP diagrams, ${cleanStats.sqlBatchesRebuilt} SQL batches).`
    );
  }

  if (hunted.verifiedCount > 0) {
    changes.push(
      `Hunted ${hunted.verifiedCount} positive-DOM proxies (${hunted.wafPiercerCount} card-verified myschool.ng WAF-piercers across ${Object.keys(hunted.byProvider).join(",")}).`
    );
  }

  // 1. Compact completed gh-tree:<repo>:<subfile> cursors into their repo-level :__ALL__ summaries
  const completedTreePrefixes = new Set(
    rawCursors
      .filter((c) => c.cursorKey.startsWith("gh-tree:") && c.cursorKey.endsWith(":__ALL__") && c.status === "completed")
      .map((c) => c.cursorKey.replace(/:__ALL__$/, ""))
  );

  const compacted: CrawlCursorEntry[] = [];
  let removedBloat = 0;

  for (const c of rawCursors) {
    if (
      (c.source as string) === "nigerian-scholars" ||
      c.cursorKey.startsWith("nigerianscholars:") ||
      c.cursorKey.startsWith("gh-tree:Rila-JAMB-CBT")
    ) {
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
    changes.push(`Compacted cursor ledger (-${removedBloat} completed sub-file entries).`);
  }

  // 2. Heal zero-harvest captive-200 web cursors & unlock ready backoff cursors
  let healedZeroHarvestWeb = 0;
  let unlockedReady = 0;
  let quarantinedCount = 0;

  for (const c of compacted) {
    const isWebSource = c.source !== "github-datasets" && c.source !== "inbox";
    const isCoreClassroomZero =
      c.source === "public-classroom" &&
      c.status === "completed" &&
      c.totalHarvested === 0 &&
      (c.examBody === "JAMB" || c.examBody === "WAEC" || c.examBody === "NECO");

    // Heal web cursors poisoned by captive HTTP-200 proxy responses (completed with 0 harvested)
    if (isWebSource && c.status === "completed" && c.totalHarvested === 0 && (isFirstV38Boot || isCoreClassroomZero)) {
      c.status = "active";
      c.nextPage = 1;
      c.consecutiveBlocks = 0;
      c.nextRetryAfter = null;
      c.updatedAt = new Date().toISOString();
      healedZeroHarvestWeb++;
      continue;
    }

    if (isFirstV38Boot && (c.status === "blocked" || c.status === "asn_quarantined")) {
      c.status = "active";
      c.consecutiveBlocks = 0;
      c.nextRetryAfter = null;
      c.updatedAt = new Date().toISOString();
      unlockedReady++;
      continue;
    }

    if (hasProxies && c.status === "asn_quarantined") {
      const retryEpoch = c.nextRetryAfter ? Date.parse(c.nextRetryAfter) : 0;
      if (!retryEpoch || nowMs >= retryEpoch) {
        c.status = "active";
        c.consecutiveBlocks = 0;
        c.nextRetryAfter = null;
        c.updatedAt = new Date().toISOString();
        unlockedReady++;
      } else {
        c.status = "blocked";
      }
      continue;
    }

    if (c.status === "blocked") {
      const strikes = c.consecutiveBlocks ?? 1;
      if (onUnproxiedAzure && strikes >= 3 && c.totalHarvested === 0) {
        c.status = "asn_quarantined";
        c.nextRetryAfter = new Date(nowMs + 24 * 60 * 60_000).toISOString();
        c.updatedAt = new Date().toISOString();
        quarantinedCount++;
        continue;
      }

      const retryEpoch = c.nextRetryAfter
        ? Date.parse(c.nextRetryAfter)
        : Date.parse(c.updatedAt) + 20 * 60_000;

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

  if (isFirstV38Boot) {
    cfg.proxyHunterBootstrapRev = PROXY_HUNTER_BOOTSTRAP_REV;
  }

  if (healedZeroHarvestWeb > 0) {
    changes.push(`Healed ${healedZeroHarvestWeb} zero-harvest captive-200 web cursor(s) back to 'active' p.1.`);
  }
  if (quarantinedCount > 0) {
    changes.push(`Quarantined ${quarantinedCount} unproxied datacenter cursor(s) for 24h.`);
  }
  if (unlockedReady > 0 || healedZeroHarvestWeb > 0) {
    cfg.userAgentIndex = (cfg.userAgentIndex + 1) % USER_AGENT_POOL.length;
    if (unlockedReady > 0) {
      changes.push(`Unlocked ${unlockedReady} cooled-down cursor(s) & rotated UA to #${cfg.userAgentIndex}.`);
    }
  }

  await saveCursors(compacted);

  const baseOrder = ["inbox", "github-datasets", "passnownow", "myschoolgist", "assure", "public-classroom"];
  const activeSources = new Set(compacted.filter((c) => c.status === "active").map((c) => c.source));
  const prioritized = [
    ...baseOrder.filter((a) => a === "inbox" || a === "github-datasets" || activeSources.has(a as any)),
    ...baseOrder.filter((a) => a !== "inbox" && a !== "github-datasets" && !activeSources.has(a as any)),
  ];

  if (JSON.stringify(prioritized) !== JSON.stringify(cfg.adapterPriorityOrder)) {
    cfg.adapterPriorityOrder = prioritized;
    changes.push(`Updated priority queue to [${prioritized.join(" -> ")}].`);
  }

  void runs;
  cfg.updatedAt = new Date().toISOString();
  if (changes.length > 0) {
    cfg.lastTuningAction = changes.join(" | ");
  }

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
