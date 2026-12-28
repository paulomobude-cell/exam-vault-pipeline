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

/**
 * Autonomous Hourly Controller (`scripts/hourly-autotune.ts`):
 * Runs at the start of every 1-hour GitHub Actions tick, audits previous run telemetry and
 * blocked/stalled cursors, and automatically mutates crawl strategy before harvesting:
 *  1. Unblocks 'blocked' cursors after a >=1h cooldown, rotating User-Agent & enabling Playwright direct mode.
 *  2. Backs off requestDelayMs & reduces maxPagesPerAdapter on WAF blocks/failures, or scales speed up on clean runs.
 *  3. Re-orders adapter execution priority so active, uncompleted adapters with high yield run first.
 */
async function main() {
  const cfg = loadRuntimeConfigSync();
  const cursors = await loadCursors();
  const runs = await loadRunHistory();
  const changes: string[] = [];
  const nowMs = Date.now();

  // 1. Inspect blocked cursors -> rotate UA, force Playwright for that source, increase polite delay, and re-activate
  const blockedCursors = cursors.filter((c) => c.status === "blocked");
  if (blockedCursors.length > 0) {
    cfg.userAgentIndex = (cfg.userAgentIndex + 1) % USER_AGENT_POOL.length;
    changes.push(`Rotated User-Agent pool index to #${cfg.userAgentIndex} due to ${blockedCursors.length} blocked cursor(s).`);

    if (cfg.requestDelayMs < 1600) {
      cfg.requestDelayMs = Math.min(1800, cfg.requestDelayMs + 350);
      changes.push(`Increased requestDelayMs backoff to ${cfg.requestDelayMs}ms.`);
    }

    const blockedSources = new Set(blockedCursors.map((c) => c.source));
    for (const src of blockedSources) {
      if (!cfg.forcePlaywrightAdapters.includes(src)) {
        cfg.forcePlaywrightAdapters.push(src);
        changes.push(`Enabled direct Playwright Chromium bypass for adapter '${src}'.`);
      }
    }

    // Re-queue blocked cursors whose last attempt was >= 45 minutes ago
    let unblockedCount = 0;
    for (const bc of blockedCursors) {
      const ageMinutes = (nowMs - new Date(bc.updatedAt).getTime()) / 60_000;
      if (!Number.isFinite(ageMinutes) || ageMinutes >= 45) {
        bc.status = "active";
        bc.updatedAt = new Date().toISOString();
        await upsertCursor(bc);
        unblockedCount++;
      }
    }
    if (unblockedCount > 0) {
      changes.push(`Re-queued ${unblockedCount} cooled-down cursor(s) from 'blocked' -> 'active'.`);
    }
  } else {
    // Clean previous window: gently tighten delay and expand page budget for higher hourly throughput
    const lastRun = runs[0];
    if (lastRun && lastRun.status !== "failed") {
      if (cfg.requestDelayMs > 350) {
        cfg.requestDelayMs = Math.max(350, cfg.requestDelayMs - 100);
        changes.push(`Clean run streak: tightened requestDelayMs to ${cfg.requestDelayMs}ms.`);
      }
      if (lastRun.newCanonical > 100 && cfg.maxPagesPerAdapter < 110) {
        cfg.maxPagesPerAdapter = Math.min(110, cfg.maxPagesPerAdapter + 15);
        changes.push(`High yield (+${lastRun.newCanonical} canonical Qs): scaled maxPagesPerAdapter to ${cfg.maxPagesPerAdapter}.`);
      }
    }
  }

  // 2. If last run failed outright, shrink batch size so partial commits always land cleanly
  if (runs[0]?.status === "failed" && cfg.maxPagesPerAdapter > 30) {
    cfg.maxPagesPerAdapter = Math.max(30, Math.floor(cfg.maxPagesPerAdapter * 0.6));
    changes.push(`Previous run failed (${runs[0].errorMessage ?? "unknown"}): reduced maxPagesPerAdapter to ${cfg.maxPagesPerAdapter}.`);
  }

  // 3. Deprioritize adapters whose cursors are all marked 'completed' so active crawlers get full hourly budget
  const activeSources = new Set(cursors.filter((c) => c.status === "active").map((c) => c.source));
  const completedOnlySources = new Set(
    cursors
      .map((c) => c.source)
      .filter((s) => !activeSources.has(s) && cursors.some((c) => c.source === s && c.status === "completed"))
  );

  if (completedOnlySources.size > 0) {
    const prioritized = [
      ...cfg.adapterPriorityOrder.filter((a) => a === "inbox" || !completedOnlySources.has(a as any)),
      ...cfg.adapterPriorityOrder.filter((a) => a !== "inbox" && completedOnlySources.has(a as any)),
    ];
    if (JSON.stringify(prioritized) !== JSON.stringify(cfg.adapterPriorityOrder)) {
      cfg.adapterPriorityOrder = prioritized;
      changes.push(`Re-ordered adapter priority to [${prioritized.join(" -> ")}] so unfinished sources drain first.`);
    }
  }

  cfg.updatedAt = new Date().toISOString();
  cfg.lastTuningAction =
    changes.length > 0 ? changes.join(" | ") : "Hourly health audit passed — parameters optimal.";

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
    await fs.writeFile(LOG_PATH, JSON.stringify(existingLog.slice(0, 72), null, 2) + "\n", "utf8");
    console.log(`[HourlyAutotune] Applied ${changes.length} runtime adjustment(s):\n - ${changes.join("\n - ")}`);
  } else {
    console.log("[HourlyAutotune] All cursors healthy; keeping current runtime parameters.");
  }
}

main().catch((err) => {
  console.error("[HourlyAutotune] Error:", err);
  process.exit(1);
});
