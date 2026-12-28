import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Browser, chromium, request as playwrightRequest } from "playwright";

export const USER_AGENT_POOL = [
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
];

export interface RuntimeConfig {
  updatedAt: string;
  cleanRevision?: string;
  continuousLoopEnabled: boolean;
  loopBreakSeconds: number;
  idleBreakSeconds: number;
  userAgentIndex: number;
  requestDelayMs: number;
  maxPagesPerAdapter: number;
  forcePlaywrightAdapters: string[];
  adapterPriorityOrder: string[];
  lastTuningAction: string;
}

export interface PlaywrightProxySettings {
  server: string;
  username?: string;
  password?: string;
}

export interface ParsedProxyEndpoint {
  proxyId: string;
  maskedEndpoint: string;
  playwrightConfig: PlaywrightProxySettings;
}

export interface ProxyHealthRecord {
  proxyId: string;
  maskedEndpoint: string;
  totalRequests: number;
  successes: number;
  networkFailures: number;
  wafBlocks: number;
  authErrors: number;
  consecutiveFailures: number;
  ewmaLatencyMs: number;
  status: "healthy" | "degraded" | "quarantined";
  cooldownUntil: string | null;
  lastOutcome: string;
  lastUsedAt: string | null;
}

export interface ProxyHealthLedger {
  updatedAt: string;
  poolSize: number;
  roundRobinCursor: number;
  proxies: ProxyHealthRecord[];
}

const PROXY_HEALTH_PATH = path.resolve("vault/ledger/proxy-health.json");

const DEFAULT_ADAPTER_ORDER = [
  "inbox",
  "github-datasets",
  "myschoolgist",
  "passnownow",
  "assure",
  "public-classroom",
];

export function loadRuntimeConfigSync(): RuntimeConfig {
  try {
    const raw = fs.readFileSync(path.resolve("vault/ledger/runtime-config.json"), "utf8");
    const parsed = JSON.parse(raw) as Partial<RuntimeConfig>;
    return {
      updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      cleanRevision: parsed.cleanRevision,
      continuousLoopEnabled: parsed.continuousLoopEnabled ?? true,
      loopBreakSeconds: parsed.loopBreakSeconds ?? 60,
      idleBreakSeconds: parsed.idleBreakSeconds ?? 300,
      userAgentIndex: parsed.userAgentIndex ?? 0,
      requestDelayMs: parsed.requestDelayMs ?? 650,
      maxPagesPerAdapter: parsed.maxPagesPerAdapter ?? 60,
      forcePlaywrightAdapters: parsed.forcePlaywrightAdapters ?? [],
      adapterPriorityOrder: (parsed.adapterPriorityOrder ?? DEFAULT_ADAPTER_ORDER).filter(
        (a) => a !== "nigerian-scholars"
      ),
      lastTuningAction: parsed.lastTuningAction ?? "Default config",
    };
  } catch {
    return {
      updatedAt: new Date().toISOString(),
      continuousLoopEnabled: true,
      loopBreakSeconds: 60,
      idleBreakSeconds: 300,
      userAgentIndex: 0,
      requestDelayMs: 650,
      maxPagesPerAdapter: 60,
      forcePlaywrightAdapters: [],
      adapterPriorityOrder: DEFAULT_ADAPTER_ORDER,
      lastTuningAction: "Default fallback config",
    };
  }
}

/**
 * Parses a single proxy token into Playwright proxy settings + a credential-free masked identifier.
 * Supports:
 *  - http://user:pass@host:port
 *  - https://user:pass@host:port
 *  - socks5://user:pass@host:port
 *  - http://host:port
 *  - host:port:user:pass (common Webshare / IPRoyal / Smartproxy export format)
 *  - host:port
 */
export function parseSingleProxyToken(rawToken: string): ParsedProxyEndpoint | null {
  const token = rawToken.trim();
  if (!token) return null;

  let normalized = token;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(normalized)) {
    const colonParts = normalized.split(":");
    if (colonParts.length === 4 && /^\d+$/.test(colonParts[1])) {
      const [host, port, user, pass] = colonParts;
      normalized = `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
    } else if (colonParts.length === 2 && /^\d+$/.test(colonParts[1])) {
      normalized = `http://${normalized}`;
    } else {
      normalized = `http://${normalized}`;
    }
  }

  try {
    const u = new URL(normalized);
    if (!u.hostname) return null;
    const protocol = u.protocol.toLowerCase();
    if (!["http:", "https:", "socks5:", "socks4:"].includes(protocol)) return null;

    const portPart = u.port ? `:${u.port}` : "";
    const server = `${protocol}//${u.hostname}${portPart}`;
    const username = u.username ? decodeURIComponent(u.username) : undefined;
    const password = u.password ? decodeURIComponent(u.password) : undefined;

    const hash = crypto.createHash("sha256").update(`${server}|${username ?? ""}`).digest("hex").slice(0, 8);
    const proxyId = `px_${hash}`;
    const authMask = username ? "***@" : "";
    const maskedEndpoint = `${protocol}//${authMask}${u.hostname}${portPart}`;

    return {
      proxyId,
      maskedEndpoint,
      playwrightConfig: {
        server,
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
      },
    };
  } catch {
    return null;
  }
}

/**
 * Loads deduplicated proxy endpoints from `CRAWL_PROXY_POOL` (comma, semicolon, or newline separated),
 * with fallback to single `CRAWL_PROXY_URL`.
 */
export function getConfiguredProxyPool(): ParsedProxyEndpoint[] {
  const rawPool = [process.env.CRAWL_PROXY_POOL ?? "", process.env.CRAWL_PROXY_URL ?? ""]
    .filter(Boolean)
    .join(",");

  if (!rawPool.trim()) return [];

  const seen = new Set<string>();
  const endpoints: ParsedProxyEndpoint[] = [];
  for (const part of rawPool.split(/[,;\r\n]+/)) {
    const parsed = parseSingleProxyToken(part);
    if (parsed && !seen.has(parsed.proxyId)) {
      seen.add(parsed.proxyId);
      endpoints.push(parsed);
    }
  }
  return endpoints;
}

export function hasConfiguredProxyPool(): boolean {
  return getConfiguredProxyPool().length > 0;
}

/**
 * Returns true ONLY when running on GitHub's standard Azure VM with zero proxy pool configured.
 * Once `CRAWL_PROXY_POOL` is set in GitHub Actions secrets, this returns false so ASN-quarantined cursors unlock!
 */
export function isUnproxiedAzureRunner(): boolean {
  const onGhHosted =
    process.env.GITHUB_ACTIONS === "true" &&
    (process.env.RUNNER_ENVIRONMENT === "github-hosted" || !process.env.RUNNER_ENVIRONMENT);
  return onGhHosted && !hasConfiguredProxyPool();
}

/**
 * Per-Proxy Health Manager (persisted with redacted identifiers in vault/ledger/proxy-health.json)
 */
class ProxyPoolManager {
  private pool: ParsedProxyEndpoint[] = [];
  private healthById = new Map<string, ProxyHealthRecord>();
  private roundRobinCursor = 0;
  private initialized = false;
  private dirty = false;

  private ensureInitialized() {
    const currentPool = getConfiguredProxyPool();
    if (this.initialized && currentPool.length === this.pool.length) return;
    this.pool = currentPool;
    this.initialized = true;

    let savedLedger: Partial<ProxyHealthLedger> | null = null;
    try {
      savedLedger = JSON.parse(fs.readFileSync(PROXY_HEALTH_PATH, "utf8"));
    } catch {
      savedLedger = null;
    }

    if (typeof savedLedger?.roundRobinCursor === "number" && Number.isFinite(savedLedger.roundRobinCursor)) {
      this.roundRobinCursor = savedLedger.roundRobinCursor;
    }

    const savedMap = new Map<string, ProxyHealthRecord>();
    for (const rec of savedLedger?.proxies ?? []) {
      if (rec?.proxyId) savedMap.set(rec.proxyId, rec);
    }

    this.healthById.clear();
    for (const ep of this.pool) {
      const prev = savedMap.get(ep.proxyId);
      this.healthById.set(ep.proxyId, {
        proxyId: ep.proxyId,
        maskedEndpoint: ep.maskedEndpoint,
        totalRequests: prev?.totalRequests ?? 0,
        successes: prev?.successes ?? 0,
        networkFailures: prev?.networkFailures ?? 0,
        wafBlocks: prev?.wafBlocks ?? 0,
        authErrors: prev?.authErrors ?? 0,
        consecutiveFailures: prev?.consecutiveFailures ?? 0,
        ewmaLatencyMs: prev?.ewmaLatencyMs ?? 800,
        status: prev?.status ?? "healthy",
        cooldownUntil: prev?.cooldownUntil ?? null,
        lastOutcome: prev?.lastOutcome ?? "ready",
        lastUsedAt: prev?.lastUsedAt ?? null,
      });
    }
  }

  get size(): number {
    this.ensureInitialized();
    return this.pool.length;
  }

  /**
   * Selects up to `maxCount` distinct proxies ordered by health + round-robin cursor rotation.
   * Quarantined/cooling-down proxies are skipped unless all proxies are cooling down (in which case
   * the soonest-to-expire proxy is chosen rather than leaking the runner's direct Azure IP).
   */
  selectCandidateProxies(maxCount = 3): ParsedProxyEndpoint[] {
    this.ensureInitialized();
    if (this.pool.length === 0) return [];

    const nowMs = Date.now();
    const n = this.pool.length;
    const startIdx = this.roundRobinCursor % n;
    this.roundRobinCursor = (this.roundRobinCursor + 1) % n;
    this.dirty = true;

    const rotated: ParsedProxyEndpoint[] = [];
    for (let offset = 0; offset < n; offset++) {
      rotated.push(this.pool[(startIdx + offset) % n]);
    }

    const available: Array<{ ep: ParsedProxyEndpoint; score: number }> = [];
    const cooling: Array<{ ep: ParsedProxyEndpoint; wakeMs: number }> = [];

    rotated.forEach((ep, rotationRank) => {
      const rec = this.healthById.get(ep.proxyId)!;
      const wakeMs = rec.cooldownUntil ? Date.parse(rec.cooldownUntil) : 0;

      if (Number.isFinite(wakeMs) && wakeMs > nowMs) {
        cooling.push({ ep, wakeMs });
        return;
      }

      if (rec.cooldownUntil) {
        // Cooldown expired -> promote to degraded probation
        rec.cooldownUntil = null;
        if (rec.status === "quarantined") rec.status = "degraded";
      }

      const successRate = rec.totalRequests >= 3 ? rec.successes / rec.totalRequests : 0.85;
      const streakPenalty = rec.consecutiveFailures * 0.25;
      const latencyPenalty = Math.min(0.25, rec.ewmaLatencyMs / 25_000);
      // Small rotationRank bonus preserves round-robin fairness across equally healthy proxies
      const rotationTieBreaker = (n - rotationRank) / (n * 10);
      const score = successRate - streakPenalty - latencyPenalty + rotationTieBreaker;

      available.push({ ep, score });
    });

    available.sort((a, b) => b.score - a.score);
    const chosen = available.map((a) => a.ep).slice(0, maxCount);

    if (chosen.length === 0 && cooling.length > 0) {
      cooling.sort((a, b) => a.wakeMs - b.wakeMs);
      chosen.push(cooling[0].ep);
    }

    return chosen;
  }

  recordSuccess(proxyId: string, latencyMs: number) {
    this.ensureInitialized();
    const rec = this.healthById.get(proxyId);
    if (!rec) return;

    rec.totalRequests++;
    rec.successes++;
    rec.consecutiveFailures = 0;
    rec.cooldownUntil = null;
    rec.status = "healthy";
    rec.ewmaLatencyMs = Math.round(rec.ewmaLatencyMs * 0.7 + Math.max(50, latencyMs) * 0.3);
    rec.lastOutcome = `ok (${Math.round(latencyMs)}ms)`;
    rec.lastUsedAt = new Date().toISOString();
    this.dirty = true;
  }

  recordFailure(
    proxyId: string,
    kind: "waf_block" | "network_error" | "proxy_auth",
    detailStatus?: number
  ) {
    this.ensureInitialized();
    const rec = this.healthById.get(proxyId);
    if (!rec) return;

    rec.totalRequests++;
    rec.consecutiveFailures++;
    rec.lastUsedAt = new Date().toISOString();

    if (kind === "waf_block") rec.wafBlocks++;
    else if (kind === "proxy_auth") rec.authErrors++;
    else rec.networkFailures++;

    // Per-proxy exponential cooldown:
    //  - proxy_auth (HTTP 407): immediate 60m quarantine
    //  - 1st failure: 0m (just rotates to next proxy)
    //  - 2nd consecutive failure: 2m cooldown
    //  - 3rd consecutive failure: 10m cooldown
    //  - 4th+ consecutive failure: 45m quarantine
    let cooldownMinutes = 0;
    if (kind === "proxy_auth" || detailStatus === 407) {
      cooldownMinutes = 60;
      rec.status = "quarantined";
    } else if (rec.consecutiveFailures === 1) {
      cooldownMinutes = 0;
      rec.status = "degraded";
    } else if (rec.consecutiveFailures === 2) {
      cooldownMinutes = 2;
      rec.status = "degraded";
    } else if (rec.consecutiveFailures === 3) {
      cooldownMinutes = 10;
      rec.status = "quarantined";
    } else {
      cooldownMinutes = 45;
      rec.status = "quarantined";
    }

    rec.cooldownUntil =
      cooldownMinutes > 0 ? new Date(Date.now() + cooldownMinutes * 60_000).toISOString() : null;
    rec.lastOutcome = `${kind}${detailStatus ? ` (HTTP ${detailStatus})` : ""}${
      cooldownMinutes > 0 ? ` -> cooldown ${cooldownMinutes}m` : ""
    }`;
    this.dirty = true;

    console.warn(
      `[ProxyHealth] ${rec.proxyId} (${rec.maskedEndpoint}) ${rec.lastOutcome} [streak=${rec.consecutiveFailures}]`
    );
  }

  flushToDiskSync() {
    this.ensureInitialized();
    if (this.pool.length === 0 && !fs.existsSync(PROXY_HEALTH_PATH)) return;
    if (!this.dirty && fs.existsSync(PROXY_HEALTH_PATH)) return;

    const ledger: ProxyHealthLedger = {
      updatedAt: new Date().toISOString(),
      poolSize: this.pool.length,
      roundRobinCursor: this.roundRobinCursor,
      proxies: Array.from(this.healthById.values()),
    };

    fs.mkdirSync(path.dirname(PROXY_HEALTH_PATH), { recursive: true });
    fs.writeFileSync(PROXY_HEALTH_PATH, JSON.stringify(ledger, null, 2) + "\n", "utf8");
    this.dirty = false;
  }

  getSummary(): ProxyHealthLedger {
    this.ensureInitialized();
    return {
      updatedAt: new Date().toISOString(),
      poolSize: this.pool.length,
      roundRobinCursor: this.roundRobinCursor,
      proxies: Array.from(this.healthById.values()),
    };
  }
}

export const proxyPoolManager = new ProxyPoolManager();

export function loadProxyHealthLedgerSync(): ProxyHealthLedger | null {
  if (hasConfiguredProxyPool()) {
    return proxyPoolManager.getSummary();
  }
  try {
    return JSON.parse(fs.readFileSync(PROXY_HEALTH_PATH, "utf8")) as ProxyHealthLedger;
  } catch {
    return null;
  }
}

const WAF_BLOCK_PATTERNS =
  /Just a moment\.\.\.|cf-browser-verification|cf-turnstile|_cf_chl_opt|challenge-platform|Attention Required!|Verify you are human|Access denied|sucuri_cloudproxy_js|Checking your browser/i;

export function isWafChallengeOrBlock(status: number, bodyText: string): boolean {
  if (status === 401 || status === 403 || status === 429 || status === 503) return true;
  if (WAF_BLOCK_PATTERNS.test(bodyText)) return true;
  return false;
}

const hostBlockStrikes = new Map<string, number>();
const CIRCUIT_BREAKER_THRESHOLD = 2;

function getHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return url;
  }
}

export function isHostCircuitOpen(url: string): boolean {
  return (hostBlockStrikes.get(getHost(url)) ?? 0) >= CIRCUIT_BREAKER_THRESHOLD;
}

function recordHostOutcome(url: string, blocked: boolean) {
  const host = getHost(url);
  if (blocked) {
    const next = (hostBlockStrikes.get(host) ?? 0) + 1;
    hostBlockStrikes.set(host, next);
    if (next === CIRCUIT_BREAKER_THRESHOLD) {
      console.warn(
        `[CircuitBreaker] Tripped for ${host} after ${next} consecutive multi-proxy WAF blocks — halting further hits to ${host} this leg.`
      );
    }
  } else {
    hostBlockStrikes.set(host, 0);
  }
}

let sharedBrowser: Browser | null = null;
let sharedBrowserPerContextProxyMode = false;

async function getStealthBrowser(usePerContextProxy: boolean): Promise<Browser> {
  if (sharedBrowser && sharedBrowserPerContextProxyMode !== usePerContextProxy) {
    await sharedBrowser.close().catch(() => {});
    sharedBrowser = null;
  }
  if (!sharedBrowser) {
    sharedBrowserPerContextProxyMode = usePerContextProxy;
    sharedBrowser = await chromium.launch({
      headless: true,
      args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
      // Chromium requires a launch-level placeholder proxy to enable per-context proxy rotation
      ...(usePerContextProxy ? { proxy: { server: "http://per-context" } } : {}),
    });
  }
  return sharedBrowser;
}

/**
 * Executes a lightweight HTTP GET either directly (when no proxy pool exists)
 * or through Playwright's native `APIRequestContext` bound to the chosen proxy (supports HTTP/HTTPS/SOCKS5 + auth).
 */
async function performFastHttpGet(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  proxy?: ParsedProxyEndpoint
): Promise<{ status: number; text: string; headersMap: Record<string, string> }> {
  if (!proxy) {
    const res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    const headersMap: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headersMap[k] = v;
    });
    return { status: res.status, text, headersMap };
  }

  const reqCtx = await playwrightRequest.newContext({
    proxy: proxy.playwrightConfig,
    extraHTTPHeaders: headers,
    ignoreHTTPSErrors: true,
    timeout: timeoutMs,
  });
  try {
    const res = await reqCtx.get(url, { timeout: timeoutMs });
    const text = await res.text();
    return { status: res.status(), text, headersMap: res.headers() };
  } finally {
    await reqCtx.dispose().catch(() => {});
  }
}

/**
 * Shared HTML fetcher with automatic `CRAWL_PROXY_POOL` rotation, per-proxy health scoring,
 * intra-request failover across up to 3 proxies, and stealth Playwright Chromium fallback.
 */
export async function fetchHtmlWithFallback(
  url: string,
  options: { timeoutMs?: number; allowPlaywrightFallback?: boolean; adapterName?: string } = {}
): Promise<{ html: string | null; blocked: boolean; status: number; circuitOpen?: boolean }> {
  if (isHostCircuitOpen(url)) {
    return { html: null, blocked: true, status: 403, circuitOpen: true };
  }

  const cfg = loadRuntimeConfigSync();
  const ua = USER_AGENT_POOL[cfg.userAgentIndex % USER_AGENT_POOL.length];
  const timeoutMs = options.timeoutMs ?? 22_000;
  const allowPlaywright = options.allowPlaywrightFallback ?? true;
  const forcePlaywright =
    Boolean(options.adapterName) && cfg.forcePlaywrightAdapters.includes(options.adapterName!);

  const candidates = proxyPoolManager.selectCandidateProxies(3);
  const slots: Array<ParsedProxyEndpoint | undefined> =
    candidates.length > 0 ? candidates : [undefined];

  let lastStatus = 0;

  // Pass 1: Fast HTTP GET across rotated candidate proxies (unless adapter forces Chromium directly)
  if (!forcePlaywright) {
    for (const proxy of slots) {
      const t0 = Date.now();
      try {
        const res = await performFastHttpGet(
          url,
          {
            "User-Agent": ua,
            Accept: "text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-NG,en-US;q=0.9,en;q=0.8",
          },
          timeoutMs,
          proxy
        );
        lastStatus = res.status;

        if (res.status === 407 && proxy) {
          proxyPoolManager.recordFailure(proxy.proxyId, "proxy_auth", 407);
          continue;
        }
        if (res.status === 404) {
          if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0);
          recordHostOutcome(url, false);
          return { html: null, blocked: false, status: 404 };
        }
        if (res.status >= 200 && res.status < 300 && !isWafChallengeOrBlock(res.status, res.text)) {
          if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0);
          recordHostOutcome(url, false);
          return { html: res.text, blocked: false, status: res.status };
        }
        if (proxy) {
          proxyPoolManager.recordFailure(proxy.proxyId, "waf_block", res.status);
        }
      } catch {
        if (proxy) {
          proxyPoolManager.recordFailure(proxy.proxyId, "network_error");
        }
      }
    }
  }

  if (!allowPlaywright) {
    recordHostOutcome(url, true);
    return { html: null, blocked: true, status: lastStatus };
  }

  // Pass 2: Stealth Playwright Chromium fallback rotating across healthy proxy contexts
  const browserCandidates = proxyPoolManager.selectCandidateProxies(Math.min(2, Math.max(1, proxyPoolManager.size)));
  const browserSlots: Array<ParsedProxyEndpoint | undefined> =
    browserCandidates.length > 0 ? browserCandidates : [undefined];

  for (const proxy of browserSlots) {
    const t0 = Date.now();
    let context: Awaited<ReturnType<Browser["newContext"]>> | null = null;
    try {
      const browser = await getStealthBrowser(Boolean(proxy));
      context = await browser.newContext({
        userAgent: ua,
        viewport: { width: 1366, height: 768 },
        locale: "en-NG",
        ignoreHTTPSErrors: true,
        ...(proxy ? { proxy: proxy.playwrightConfig } : {}),
      });
      await context.addInitScript(() => {
        Object.defineProperty(navigator, "webdriver", { get: () => false });
      });

      const page = await context.newPage();
      const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForTimeout(Math.max(1800, cfg.requestDelayMs));
      const html = await page.content();
      const status = resp?.status() ?? 200;
      lastStatus = status;
      await context.close();
      context = null;

      if (status === 407 && proxy) {
        proxyPoolManager.recordFailure(proxy.proxyId, "proxy_auth", 407);
        continue;
      }
      if (status === 404) {
        if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0);
        recordHostOutcome(url, false);
        return { html: null, blocked: false, status: 404 };
      }
      if (isWafChallengeOrBlock(status, html)) {
        if (proxy) proxyPoolManager.recordFailure(proxy.proxyId, "waf_block", status);
        continue;
      }

      if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0);
      recordHostOutcome(url, false);
      return { html, blocked: false, status };
    } catch {
      if (context) await context.close().catch(() => {});
      if (proxy) proxyPoolManager.recordFailure(proxy.proxyId, "network_error");
    }
  }

  recordHostOutcome(url, true);
  return { html: null, blocked: true, status: lastStatus };
}

/**
 * Shared JSON fetcher with automatic `CRAWL_PROXY_POOL` rotation, per-proxy health scoring,
 * and stealth Chromium fallback for WAF-protected WordPress REST APIs.
 */
export async function fetchJsonWithHeaders<T = any>(
  url: string,
  extraHeaders: Record<string, string> = {},
  adapterName?: string
): Promise<{ data: T | null; headers: Headers | null; status: number; blocked: boolean; circuitOpen?: boolean }> {
  if (isHostCircuitOpen(url)) {
    return { data: null, headers: null, status: 403, blocked: true, circuitOpen: true };
  }

  const cfg = loadRuntimeConfigSync();
  const ua = USER_AGENT_POOL[cfg.userAgentIndex % USER_AGENT_POOL.length];
  const forcePlaywright =
    Boolean(adapterName) && cfg.forcePlaywrightAdapters.includes(adapterName!);

  const candidates = proxyPoolManager.selectCandidateProxies(3);
  const slots: Array<ParsedProxyEndpoint | undefined> =
    candidates.length > 0 ? candidates : [undefined];

  let lastStatus = 0;

  if (!forcePlaywright) {
    for (const proxy of slots) {
      const t0 = Date.now();
      try {
        const res = await performFastHttpGet(
          url,
          {
            "User-Agent": ua,
            Accept: "application/json,text/plain,*/*",
            ...extraHeaders,
          },
          25_000,
          proxy
        );
        lastStatus = res.status;

        if (res.status === 407 && proxy) {
          proxyPoolManager.recordFailure(proxy.proxyId, "proxy_auth", 407);
          continue;
        }
        if (res.status === 400 || res.status === 404) {
          if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0);
          recordHostOutcome(url, false);
          return { data: null, headers: new Headers(res.headersMap), status: res.status, blocked: false };
        }
        if (res.status >= 200 && res.status < 300 && !isWafChallengeOrBlock(res.status, res.text)) {
          const parsed = JSON.parse(res.text) as T;
          if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0);
          recordHostOutcome(url, false);
          return { data: parsed, headers: new Headers(res.headersMap), status: res.status, blocked: false };
        }
        if (proxy) proxyPoolManager.recordFailure(proxy.proxyId, "waf_block", res.status);
      } catch {
        if (proxy) proxyPoolManager.recordFailure(proxy.proxyId, "network_error");
      }
    }
  }

  // Stealth Chromium JSON fallback across up to 2 proxy slots
  const browserCandidates = proxyPoolManager.selectCandidateProxies(Math.min(2, Math.max(1, proxyPoolManager.size)));
  const browserSlots: Array<ParsedProxyEndpoint | undefined> =
    browserCandidates.length > 0 ? browserCandidates : [undefined];

  for (const proxy of browserSlots) {
    const t0 = Date.now();
    let context: Awaited<ReturnType<Browser["newContext"]>> | null = null;
    try {
      const browser = await getStealthBrowser(Boolean(proxy));
      context = await browser.newContext({
        userAgent: ua,
        viewport: { width: 1366, height: 768 },
        locale: "en-NG",
        ignoreHTTPSErrors: true,
        ...(proxy ? { proxy: proxy.playwrightConfig } : {}),
      });
      await context.addInitScript(() => {
        Object.defineProperty(navigator, "webdriver", { get: () => false });
      });

      const page = await context.newPage();
      const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForTimeout(1600);
      const status = resp?.status() ?? 200;
      lastStatus = status;

      if (status === 407 && proxy) {
        await context.close();
        context = null;
        proxyPoolManager.recordFailure(proxy.proxyId, "proxy_auth", 407);
        continue;
      }
      if (status === 400 || status === 404) {
        await context.close();
        context = null;
        if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0);
        recordHostOutcome(url, false);
        return { data: null, headers: null, status, blocked: false };
      }

      const bodyText = await page.evaluate(() => document.body?.innerText ?? "");
      await context.close();
      context = null;

      if (isWafChallengeOrBlock(status, bodyText)) {
        if (proxy) proxyPoolManager.recordFailure(proxy.proxyId, "waf_block", status);
        continue;
      }

      const parsed = JSON.parse(bodyText.trim()) as T;
      if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0);
      recordHostOutcome(url, false);
      return { data: parsed, headers: null, status, blocked: false };
    } catch {
      if (context) await context.close().catch(() => {});
      if (proxy) proxyPoolManager.recordFailure(proxy.proxyId, "network_error");
    }
  }

  recordHostOutcome(url, true);
  return { data: null, headers: null, status: lastStatus, blocked: true };
}

/**
 * Binary image/diagram fetcher that also routes through `CRAWL_PROXY_POOL` when configured.
 */
export async function fetchBinaryBuffer(url: string, timeoutMs = 15_000): Promise<Buffer | null> {
  const cfg = loadRuntimeConfigSync();
  const ua = USER_AGENT_POOL[cfg.userAgentIndex % USER_AGENT_POOL.length];
  const candidates = proxyPoolManager.selectCandidateProxies(2);
  const slots: Array<ParsedProxyEndpoint | undefined> =
    candidates.length > 0 ? candidates : [undefined];

  for (const proxy of slots) {
    const t0 = Date.now();
    if (!proxy) {
      try {
        const res = await fetch(url, {
          headers: { "User-Agent": ua },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return null;
        return Buffer.from(await res.arrayBuffer());
      } catch {
        return null;
      }
    }

    const reqCtx = await playwrightRequest.newContext({
      proxy: proxy.playwrightConfig,
      extraHTTPHeaders: { "User-Agent": ua },
      ignoreHTTPSErrors: true,
      timeout: timeoutMs,
    });
    try {
      const res = await reqCtx.get(url, { timeout: timeoutMs });
      const status = res.status();
      if (status === 407) {
        proxyPoolManager.recordFailure(proxy.proxyId, "proxy_auth", 407);
        continue;
      }
      if (status >= 200 && status < 300) {
        const buf = await res.body();
        proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0);
        return buf;
      }
      if (status === 404) return null;
      proxyPoolManager.recordFailure(proxy.proxyId, "waf_block", status);
    } catch {
      proxyPoolManager.recordFailure(proxy.proxyId, "network_error");
    } finally {
      await reqCtx.dispose().catch(() => {});
    }
  }
  return null;
}

export async function closeSharedBrowser() {
  proxyPoolManager.flushToDiskSync();
  if (sharedBrowser) {
    await sharedBrowser.close().catch(() => {});
    sharedBrowser = null;
  }
}
