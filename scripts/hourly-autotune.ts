import fs from "node:fs/promises";
import path from "node:path";
import { loadCursors, loadRunHistory, upsertCursor } from "./lib/git-vault.js";
import { loadRuntimeConfigSync, RuntimeConfig, USER_AGENT_POOL } from "./lib/http.js";

interface AutotuneEvent {
  timestamp: string;
  changes: string[];
  resultingConfig: RuntimeConfig;
}

const CONFIG_PATH = path.resolve("vault/ledger/runtime-config.json");
const LOG_PATH = path.resolve("vault/ledger/autotune-log.json");

async function main() {
  const cfg = loadRuntimeConfigSync();
  const cursors = await loadCursors();
  const runs = await loadRunHistory();
  const changes: string[] = [];
  const nowMs = Date.now();

  // 0. Heal any web cursors that were prematurely marked 'completed' with 0 harvested due to HTTP 403/Turnstile on page 1
  let healedZeroWebCursors = 0;
  for (const c of cursors) {
    if (
      (c.source === "nigerian-scholars" || c.source === "public-classroom") &&
      c.status === "completed" &&
      c.totalHarvested === 0 &&
      c.nextPage <= 2
    ) {
      c.status = "active";
      c.nextPage = 1;
      c.updatedAt = new Date().toISOString();
      await upsertCursor(c);
      healedZeroWebCursors++;
    }
  }
  if (healedZeroWebCursors > 0) {
    changes.push(`Reset ${healedZeroWebCursors} zero-harvest web cursor(s) to 'active' with stealth Chromium Turnstile detection.`);
  }

  // 1. Inspect blocked cursors -> rotate UA, force Playwright for that source, and re-activate after 15-min cooldown
  const blockedCursors = cursors.filter((c) => c.status === "blocked");
  if (blockedCursors.length > 0) {
    cfg.userAgentIndex = (cfg.userAgentIndex + 1) % USER_AGENT_POOL.length;
    changes.push(`Rotated User-Agent pool index to #${cfg.userAgentIndex} (${blockedCursors.length} blocked cursor(s)).`);

    const blockedSources = new Set(blockedCursors.map((c) => c.source));
    for (const src of blockedSources) {
      if (!cfg.forcePlaywrightAdapters.includes(src)) {
        cfg.forcePlaywrightAdapters.push(src);
        changes.push(`Enabled direct Playwright Chromium bypass for adapter '${src}'.`);
      }
    }

    let unblockedCount = 0;
    for (const bc of blockedCursors) {
      const ageMinutes = (nowMs - new Date(bc.updatedAt).getTime()) / 60_000;
      if (!Number.isFinite(ageMinutes) || ageMinutes >= 15) {
        bc.status = "active";
        bc.updatedAt = new Date().toISOString();
        await upsertCursor(bc);
        unblockedCount++;
      }
    }
    if (unblockedCount > 0) {
      changes.push(`Re-queued ${unblockedCount} cooled-down cursor(s) (>=15m) from 'blocked' -> 'active'.`);
    }
  } else {
    const lastRun = runs[0];
    if (lastRun && lastRun.status !== "failed") {
      if (cfg.requestDelayMs > 400) {
        cfg.requestDelayMs = Math.max(400, cfg.requestDelayMs - 100);
        changes.push(`Clean run streak: tightened requestDelayMs to ${cfg.requestDelayMs}ms.`);
      }
      if (lastRun.newCanonical > 100 && cfg.maxPagesPerAdapter < 110) {
        cfg.maxPagesPerAdapter = Math.min(110, cfg.maxPagesPerAdapter + 15);
        changes.push(`High yield (+${lastRun.newCanonical} Qs): scaled maxPagesPerAdapter to ${cfg.maxPagesPerAdapter}.`);
      }
    }
  }

  if (runs[0]?.status === "failed" && cfg.maxPagesPerAdapter > 30) {
    cfg.maxPagesPerAdapter = Math.max(30, Math.floor(cfg.maxPagesPerAdapter * 0.6));
    changes.push(`Previous run failed: reduced maxPagesPerAdapter to ${cfg.maxPagesPerAdapter}.`);
  }

  // Always keep github-datasets near the front whenever new tree targets exist
  const desiredPriority = [
    "inbox",
    "github-datasets",
    "passnownow",
    "assure",
    "nigerian-scholars",
    "public-classroom",
  ];
  const activeSources = new Set(cursors.filter((c) => c.status === "active").map((c) => c.source));
  const prioritized = [
    ...desiredPriority.filter((a) => a === "inbox" || a === "github-datasets" || activeSources.has(a as any)),
    ...desiredPriority.filter((a) => a !== "inbox" && a !== "github-datasets" && !activeSources.has(a as any)),
  ];
  if (JSON.stringify(prioritized) !== JSON.stringify(cfg.adapterPriorityOrder)) {
    cfg.adapterPriorityOrder = prioritized;
    changes.push(`Updated adapter priority queue to [${prioritized.join(" -> ")}].`);
  }

  cfg.updatedAt = new Date().toISOString();
  cfg.lastTuningAction =
    changes.length > 0 ? changes.join(" | ") : "Continuous loop audit passed — parameters optimal.";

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
    await fs.writeFile(LOG_PATH, JSON.stringify(existingLog.slice(0, 100), null, 2) + "\n", "utf8");
    console.log(`[Autotune] Applied ${changes.length} adjustment(s):\n - ${changes.join("\n - ")}`);
  }
}

main().catch((err) => {
  console.error("[Autotune] Error:", err);
  process.exit(1);
});
