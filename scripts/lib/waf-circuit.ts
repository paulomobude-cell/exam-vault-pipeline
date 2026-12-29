import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";

export type FetchClassification = "ok" | "waf_block" | "rate_limited" | "transient_error" | "not_found";

export interface HostCircuitState {
  host: string;
  consecutiveWafBlocks: number;
  totalWafBlocks: number;
  openUntilEpochMs: number;
  lastStatus?: number;
  lastReason?: string;
  updatedAt: string;
}

const LEDGER_PATH = path.resolve("vault/ledger/host-circuits.json");
const WAF_PATTERNS = [
  /cf-browser-verification/i,
  /cdn-cgi\/challenge-platform/i,
  /just a moment\.\.\./i,
  /attention required!\s*\|\s*cloudflare/i,
  /enable javascript and cookies to continue/i,
  /ddos-guard/i,
  /incapsula|imperva/i,
  /access denied.*ray id/i,
];

export function classifyHttpResponse(status: number, bodySnippet: string): FetchClassification {
  if (status === 404 || status === 410) return "not_found";
  if (status === 429) return "rate_limited";
  if (status === 403 || status === 405 || status === 503) {
    if (WAF_PATTERNS.some((re) => re.test(bodySnippet)) || status === 403) {
      return "waf_block";
    }
  }
  if (bodySnippet.length < 4096 && WAF_PATTERNS.some((re) => re.test(bodySnippet))) {
    return "waf_block";
  }
  if (status >= 500) return "transient_error";
  return status >= 200 && status < 300 ? "ok" : "transient_error";
}

export function loadHostCircuitsSync(): Record<string, HostCircuitState> {
  if (!fsSync.existsSync(LEDGER_PATH)) return {};
  try {
    return JSON.parse(fsSync.readFileSync(LEDGER_PATH, "utf8")) as Record<string, HostCircuitState>;
  } catch {
    return {};
  }
}

export function isHostCircuitOpenSync(hostOrUrl: string, nowMs = Date.now()): boolean {
  let host = hostOrUrl.toLowerCase();
  try {
    if (hostOrUrl.includes("://")) host = new URL(hostOrUrl).hostname.toLowerCase();
  } catch {
    // keep raw string
  }
  const map = loadHostCircuitsSync();
  const state = map[host];
  return Boolean(state && state.openUntilEpochMs > nowMs);
}

export function getCircuitOpenUntilSync(hostOrUrl: string, nowMs = Date.now()): string | null {
  let host = hostOrUrl.toLowerCase();
  try {
    if (hostOrUrl.includes("://")) host = new URL(hostOrUrl).hostname.toLowerCase();
  } catch {
    // keep raw string
  }
  const map = loadHostCircuitsSync();
  const state = map[host];
  if (state && state.openUntilEpochMs > nowMs) {
    return new Date(state.openUntilEpochMs).toISOString();
  }
  return null;
}

export class HostCircuitBreaker {
  private circuits = new Map<string, HostCircuitState>();
  private dirty = false;

  loadSync(): void {
    const raw = loadHostCircuitsSync();
    this.circuits = new Map(Object.entries(raw));
  }

  async load(): Promise<void> {
    if (!fsSync.existsSync(LEDGER_PATH)) return;
    try {
      const raw = JSON.parse(await fs.readFile(LEDGER_PATH, "utf8")) as Record<string, HostCircuitState>;
      this.circuits = new Map(Object.entries(raw));
    } catch {
      this.circuits.clear();
    }
  }

  private hostOf(url: string): string {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      return url.toLowerCase();
    }
  }

  isOpen(url: string, nowMs = Date.now()): boolean {
    const state = this.circuits.get(this.hostOf(url));
    return Boolean(state && state.openUntilEpochMs > nowMs);
  }

  getOpenUntilIso(url: string, nowMs = Date.now()): string | null {
    const state = this.circuits.get(this.hostOf(url));
    if (state && state.openUntilEpochMs > nowMs) {
      return new Date(state.openUntilEpochMs).toISOString();
    }
    return null;
  }

  recordOutcome(url: string, kind: FetchClassification, status?: number, reason?: string): void {
    const host = this.hostOf(url);
    const now = Date.now();
    const prev = this.circuits.get(host) ?? {
      host,
      consecutiveWafBlocks: 0,
      totalWafBlocks: 0,
      openUntilEpochMs: 0,
      updatedAt: new Date(now).toISOString(),
    };

    if (kind === "ok") {
      prev.consecutiveWafBlocks = 0;
      prev.openUntilEpochMs = 0;
    } else if (kind === "waf_block" || kind === "rate_limited") {
      prev.consecutiveWafBlocks += 1;
      prev.totalWafBlocks += 1;
      const baseMinutes = Math.min(180, 30 * 2 ** Math.min(2, prev.consecutiveWafBlocks - 1));
      const jitterMs = Math.floor(Math.random() * 5 * 60_000);
      prev.openUntilEpochMs = now + baseMinutes * 60_000 + jitterMs;
    }

    prev.lastStatus = status;
    prev.lastReason = reason ?? kind;
    prev.updatedAt = new Date(now).toISOString();
    this.circuits.set(host, prev);
    this.dirty = true;
  }

  flushSync(): void {
    if (!this.dirty) return;
    fsSync.mkdirSync(path.dirname(LEDGER_PATH), { recursive: true });
    const obj = Object.fromEntries(
      Array.from(this.circuits.entries()).sort(([a], [b]) => a.localeCompare(b))
    );
    fsSync.writeFileSync(LEDGER_PATH, JSON.stringify(obj, null, 2) + "\n", "utf8");
    this.dirty = false;
  }

  async flush(): Promise<void> {
    if (!this.dirty) return;
    await fs.mkdir(path.dirname(LEDGER_PATH), { recursive: true });
    const obj = Object.fromEntries(
      Array.from(this.circuits.entries()).sort(([a], [b]) => a.localeCompare(b))
    );
    await fs.writeFile(LEDGER_PATH, JSON.stringify(obj, null, 2) + "\n", "utf8");
    this.dirty = false;
  }
}
