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
import { getCursorHost } from "./lib/cursor-state.js";
import { getCircuitOpenUntilSync } from "./lib/waf-circuit.js";

interface AutotuneEvent {
  timestamp: string;
  changes: string[];
  resultingConfig: RuntimeConfig;
}

const CONFIG_PATH = path.resolve("vault/ledger/runtime-config.json");
const LOG_PATH = path.resolve("vault/ledger/autotune-log.json");
const PROXY_HUNTER_BOOTSTRAP_REV = "3.8.0-positive-dom-proof";

const STRICT_WAF_SOURCES = new Set(["assure", "myschoolgist", "public-classroom"]);

async function main() {
  // 0. Sanitize blank-option/incomplete Qs, reroute BIO->PHY, link sam-oye WebP diagrams & rebuild SQL batches
  const cleanStats = await ensureVaultSanitized({ force: false, updateTelemetry: false });

  const preCfg = loadRuntimeConfigSync();
  const isFirstV38Boot = preCfg.proxyHunterBootstrapRev !== PROXY_HUNTER_BOOTSTRAP_REV;
  if (isFirstV38Boot) {
    // Wipe previous proxy-health ledger containing captive HTTP-200 relays (e.g. hunt_13e924d8)
    proxyPoolManager.resetPoisonedHistorySync();
  }

  const rawCursors = await loadCursors();
  const runs = await loadRunHistory();
  const changes: string[] = [];
  const nowMs = Date.now();

  if (cleanStats.ran) {
    changes.push(
      `Sanitized (${cleanStats.reroutedBioToPhy} BIO->PHY rerouted, -${cleanStats.purgedQuestions} invalid Qs, ${cleanStats.ngqQuestionsCleaned} ngq Qs cleaned, ${cleanStats.ngqAnswersBackfilled} answer keys backfilled, ${cleanStats.refreshedFingerprints} fingerprints refreshed, +${cleanStats.diagramsLinked} WebP diagrams, ${cleanStats.sqlBatchesRebuilt} SQL batches).`
    );
  } else if (cleanStats.massPurgeBlocked) {
    changes.push(
      `CleanVault HELD by mass-purge guard: would drop ${cleanStats.massPurgeAlert?.invalidQuestions ?? "?"} Qs / ${cleanStats.massPurgeAlert?.invalidAppearances ?? "?"} appearances. Audit vault/ledger/clean-purge-alert.json, re-check the importer for the listed sources, then retry.`
    );
    console.warn("[Autotune] CleanVault was blocked by the mass-purge guard — see vault/ledger/clean-purge-alert.json");
  }

  // 1. Compact completed gh-tree:<repo>:<subfile> cursors into their repo-level :__ALL__ summaries
  const completedTreePrefixes = new Set(
    rawCursors
      .filter((c) => c.cursorKey.startsWith("gh-tree:") && c.cursorKey.endsWith(":__ALL__") && c.status === "completed")
      .map((c) => c.cursorKey.replace(/:__ALL__$/, ""))
  );

  const compacted: CrawlCursorEntry[] = [];
  let removedBloat = 0;
  let alocpackReset = false;

  for (const c of rawCursors) {
    // One-time repair: the ogunmuyiwa alocpack JSON stores choices in a
    // singular `option: {a,b,c,d}` object which the early importer ignored, so
    // its questions were saved without options and later purged as invalid.
    // The parser fix now reads `option`; reset the completed repo cursor once
    // so those questions are re-harvested intact.
    if (
      preCfg.alocpackRepairRev !== "1" &&
      c.cursorKey === "gh-tree:ogunmuyiwa-alocpack-v2:__ALL__" &&
      c.status === "completed"
    ) {
      c.status = "active";
      c.nextPage = 1;
      c.totalHarvested = 0;
      c.consecutiveBlocks = 0;
      c.nextRetryAfter = null;
      c.updatedAt = new Date(nowMs).toISOString();
      alocpackReset = true;
    }
    if (
      (c.source as string) === "nigerian-scholars" ||
      c.cursorKey.startsWith("nigerianscholars:") ||
      c.cursorKey.startsWith("classroom:") ||
      c.cursorKey.startsWith("gh-tree:Rila-JAMB-CBT") ||
      c.cursorKey.startsWith("gh-search:hanzif1/HM-RAG:") ||
      // Legacy "y2026" streams: myschool.ng ignores exam_year=2026 and returns the
      // entire subject archive. Drop them in favour of targeted classroom-archive streams.
      (c.cursorKey.startsWith("classroom-api:") && c.cursorKey.endsWith(":y2026"))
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
    changes.push(`Compacted cursor ledger (-${removedBloat} completed/banned entries).`);
  }

  // Check if any strict-WAF web cursor is currently active or ready to unlock before spending time hunting proxies
  const hasWafWebWorkPending = compacted.some((c) => {
    if (!STRICT_WAF_SOURCES.has(c.source)) return false;
    if (c.status === "active") return true;
    if (isFirstV38Boot && (c.status === "blocked" || c.status === "asn_quarantined")) return true;
    if (c.status === "blocked" || c.status === "asn_quarantined") {
      const retryEpoch = c.nextRetryAfter
        ? Date.parse(c.nextRetryAfter)
        : Date.parse(c.updatedAt) + 20 * 60_000;
      return Number.isFinite(retryEpoch) && nowMs >= retryEpoch;
    }
    return false;
  });

  if (hasWafWebWorkPending || isFirstV38Boot) {
    const hunted = await huntAndValidateFreeProxies({ forceRefresh: isFirstV38Boot });
    proxyPoolManager.reloadFromSources();
    proxyPoolManager.flushToDiskSync();
    if (hunted.verifiedCount > 0) {
      changes.push(
        `Hunted ${hunted.verifiedCount} positive-DOM proxies (${hunted.wafPiercerCount} card-verified myschool.ng WAF-piercers across ${Object.keys(hunted.byProvider).join(",")}).`
      );
    }
  } else {
    console.log("[Autotune] Skipping proxy hunt: 0 strict-WAF web cursors active or due to unlock.");
  }

  const cfg = loadRuntimeConfigSync();
  const hasProxies = hasConfiguredProxyPool();
  const onUnproxiedAzure = isUnproxiedAzureRunner();

  // 2. One-time captive-200 heal, plus circuit-aware unlock of cooldown cursors
  let healedZeroHarvestWeb = 0;
  let unlockedReady = 0;
  let quarantinedCount = 0;
  const nowIso = new Date(nowMs).toISOString();

  for (const c of compacted) {
    const isWebSource = c.source !== "github-datasets" && c.source !== "inbox" && c.source !== "wp-portals";

    // One-time heal for web cursors poisoned by captive HTTP-200 proxy responses.
    // Legitimately empty completed cursors stay completed and are never re-healed forever.
    if (isFirstV38Boot && isWebSource && c.status === "completed" && c.totalHarvested === 0) {
      c.status = "active";
      c.nextPage = 1;
      c.consecutiveBlocks = 0;
      c.nextRetryAfter = null;
      c.updatedAt = nowIso;
      healedZeroHarvestWeb++;
      continue;
    }

    if (isFirstV38Boot && (c.status === "blocked" || c.status === "asn_quarantined")) {
      c.status = "active";
      c.consecutiveBlocks = 0;
      c.nextRetryAfter = null;
      c.updatedAt = nowIso;
      unlockedReady++;
      continue;
    }

    if (c.status === "blocked") {
      const strikes = c.consecutiveBlocks ?? 1;
      if (onUnproxiedAzure && STRICT_WAF_SOURCES.has(c.source) && strikes >= 3 && c.totalHarvested === 0) {
        c.status = "asn_quarantined";
        c.nextRetryAfter = new Date(nowMs + 24 * 60 * 60_000).toISOString();
        c.updatedAt = nowIso;
        quarantinedCount++;
        continue;
      }

      const retryEpoch = c.nextRetryAfter
        ? Date.parse(c.nextRetryAfter)
        : Date.parse(c.updatedAt) + 20 * 60_000;

      if (Number.isFinite(retryEpoch) && nowMs >= retryEpoch) {
        const host = getCursorHost(c);
        const circuitUntil = host ? getCircuitOpenUntilSync(host, nowMs) : null;
        if (circuitUntil) {
          // Never unlock a cursor into a ghost active state while its host circuit is open.
          c.nextRetryAfter = circuitUntil;
          c.updatedAt = nowIso;
        } else {
          c.status = "active";
          c.nextRetryAfter = null;
          c.updatedAt = nowIso;
          unlockedReady++;
        }
      }
      continue;
    }

    if (c.status === "asn_quarantined") {
      // ASN quarantine only applies to unproxied GitHub-hosted runners. Once a
      // proxy pool is available the reason for the quarantine is gone.
      const retryEpoch = hasProxies
        ? 0
        : c.nextRetryAfter
          ? Date.parse(c.nextRetryAfter)
          : Date.parse(c.updatedAt) + 24 * 60 * 60_000;
      if (Number.isFinite(retryEpoch) && nowMs >= retryEpoch) {
        const host = getCursorHost(c);
        const circuitUntil = host ? getCircuitOpenUntilSync(host, nowMs) : null;
        if (circuitUntil) {
          c.status = "blocked";
          c.nextRetryAfter = circuitUntil;
          c.updatedAt = nowIso;
        } else {
          c.status = "active";
          c.consecutiveBlocks = 0;
          c.nextRetryAfter = null;
          c.updatedAt = nowIso;
          unlockedReady++;
        }
      }
      continue;
    }
  }

  if (isFirstV38Boot) {
    cfg.proxyHunterBootstrapRev = PROXY_HUNTER_BOOTSTRAP_REV;
  }
  if (alocpackReset || preCfg.alocpackRepairRev !== "1") {
    cfg.alocpackRepairRev = "1";
    if (alocpackReset) {
      changes.push("Reset ogunmuyiwa-alocpack repo cursor to re-harvest with the singular `option` object parser fix.");
    }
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

  // Wave 6 Lane 1 first (Nigeria: GitHub curated/discovered banks, myschool
  // classroom archive gaps, HF Nigerian corpora), then Lane 2 global corpora
  // keep the pipeline busy whenever Nigerian sources are blocked/cooling down.
  const baseOrder = [
    "inbox",
    "ng-qbanks",
    "github-datasets",
    "public-classroom",
    "huggingface-datasets",
    "global-exams",
    "smartest-ng",
    "kuulchat-wassce",
    "ghlearner-wassce",
    "acadmate-ng",
    "schoolngr",
    "wp-portals",
    "passnownow",
    "myschoolgist",
    "assure",
  ];
  const alwaysPriority = new Set([
    "inbox",
    "ng-qbanks",
    "github-datasets",
    "public-classroom",
    "huggingface-datasets",
    "global-exams",
    "smartest-ng",
    "kuulchat-wassce",
    "ghlearner-wassce",
    "acadmate-ng",
    "schoolngr",
    "wp-portals",
  ]);
  const activeSources = new Set(compacted.filter((c) => c.status === "active").map((c) => c.source));
  const prioritized = [
    ...baseOrder.filter((a) => alwaysPriority.has(a) || activeSources.has(a as any)),
    ...baseOrder.filter((a) => !alwaysPriority.has(a) && !activeSources.has(a as any)),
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

main()
  .then(() => {
    // Explicit exit prevents lingering Playwright APIRequestContext driver processes/sockets from stalling CI
    process.exit(0);
  })
  .catch((err) => {
    console.error("[Autotune] Error:", err);
    process.exit(1);
  });
