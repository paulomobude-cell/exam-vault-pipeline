import { CrawlCursorEntry } from "./types.js";
import { getCircuitOpenUntilSync, isHostCircuitOpenSync } from "./waf-circuit.js";

type CursorLike = Pick<CrawlCursorEntry, "cursorKey" | "source">;

const WP_PORTAL_HOSTS: Record<string, string> = {
  flashlearners: "flashlearners.com",
  classnotes: "classnotes.ng",
  awajis: "awajis.com",
};

const NG_QBANK_HOSTS: Record<string, string> = {
  olevel: "olevel.ng",
  vantelum: "vantelum.com",
  skolra: "skolra.ng",
  dantops: "dantopsacademy.com.ng",
  varsity: "cbt.varsity.ng",
};

/**
 * Returns the host whose persistent WAF circuit gates this cursor, or null when
 * the cursor does not depend on a circuit-breaker-protected host.
 */
export function getCursorHost(c: CursorLike): string | null {
  const key = c.cursorKey;
  if (key.startsWith("wayback:")) return "web.archive.org";
  if (c.source === "public-classroom" || key.startsWith("classroom-")) return "myschool.ng";
  if (key.startsWith("wp-portal:")) {
    const portal = key.split(":")[1] ?? "";
    return WP_PORTAL_HOSTS[portal] ?? null;
  }
  if (c.source === "ng-qbanks" || key.startsWith("ngq:")) {
    const site = key.split(":")[1] ?? "";
    return NG_QBANK_HOSTS[site] ?? null;
  }
  switch (c.source) {
    case "passnownow":
      return "passnownow.com";
    case "myschoolgist":
      return "myschoolgist.com";
    case "assure":
      return "www.assure.ng";
    case "smartest-ng":
      return "smartest.ng";
    case "kuulchat-wassce":
      return "kuulchat.com";
    case "ghlearner-wassce":
      return "ghlearner.com";
    case "acadmate-ng":
      return "acadmate.com.ng";
    case "schoolngr":
      return "www.schoolngr.com";
    default:
      return null;
  }
}

export function getCursorCircuitOpenUntil(c: CursorLike, nowMs = Date.now()): string | null {
  const host = getCursorHost(c);
  if (!host) return null;
  return getCircuitOpenUntilSync(host, nowMs);
}

export function isCursorCircuitPaused(c: CursorLike, nowMs = Date.now()): boolean {
  const host = getCursorHost(c);
  if (!host) return false;
  return isHostCircuitOpenSync(host, nowMs);
}

/**
 * A cursor is actually runnable only when it is active, not waiting on its own
 * retry-after timestamp, and its host circuit (if any) is closed.
 */
export function isCursorRunnable(c: CursorLike & Partial<Pick<CrawlCursorEntry, "status" | "nextRetryAfter">>, nowMs = Date.now()): boolean {
  if (c.status !== "active") return false;
  if (c.nextRetryAfter) {
    const retryMs = Date.parse(c.nextRetryAfter);
    if (Number.isFinite(retryMs) && retryMs > nowMs) return false;
  }
  return !isCursorCircuitPaused(c, nowMs);
}

export function listCircuitPausedActiveCursors<T extends CursorLike & Pick<CrawlCursorEntry, "status">>(
  cursors: T[],
  nowMs = Date.now()
): T[] {
  return cursors.filter((c) => c.status === "active" && isCursorCircuitPaused(c, nowMs));
}
