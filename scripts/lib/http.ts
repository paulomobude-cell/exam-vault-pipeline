import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Browser, chromium, request as playwrightRequest } from "playwright";
import {
  huntAndValidateFreeProxies,
  loadCachedHuntedProxiesSync,
  ProxyTier,
} from "./proxy-hunter.js";

export const USER_AGENT_POOL = [
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
];

export interface RuntimeConfig {
  updatedAt: string;
  cleanRevision?: string;
  proxyHunterBootstrapRev?: string;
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
  provider: string;
  tier: ProxyTier;
  country: string;
  asnOrg: string;
  isUntrustedPublicRelay: boolean;
  playwrightConfig: PlaywrightProxySettings;
}

export interface ProxyHealthRecord {
  proxyId: string;
  maskedEndpoint: string;
  provider: string;
  tier: ProxyTier;
  country: string;
  asnOrg: string;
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
  wafPiercerCount: number;
  byProvider: Record<string, number>;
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
      proxyHunterBootstrapRev: parsed.proxyHunterBootstrapRev,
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

export function parseSingleProxyToken(rawToken: string): ParsedProxyEndpoint | null {
  const token = rawToken.trim();
  if (!token) return null;

  let normalized = token;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(normalized)) {
    const colonParts = normalized.split(":");
    if (colonParts.length === 4 && /^\d+$/.test(colonParts[1])) {
      const [host, port, user, pass] = colonParts;
      normalized = `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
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
      provider: "gh-secret",
      tier: "secret_priority",
      country: "SECRET",
      asnOrg: "configured-secret",
      isUntrustedPublicRelay: false,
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
 * Merges any optional `CRAWL_PROXY_POOL` / `CRAWL_PROXY_URL` secret proxies with the
 * autonomously hunted & live-verified free proxy pool in `/tmp/exam-vault-hunted-proxies.json`.
 */
export function getConfiguredProxyPool(): ParsedProxyEndpoint[] {
  const seen = new Set<string>();
  const endpoints: ParsedProxyEndpoint[] = [];

  const rawSecretPool = [process.env.CRAWL_PROXY_POOL ?? "", process.env.CRAWL_PROXY_URL ?? ""]
    .filter(Boolean)
    .join(",");

  if (rawSecretPool.trim()) {
    for (const part of rawSecretPool.split(/[,;\r\n]+/)) {
      const parsed = parseSingleProxyToken(part);
      if (parsed && !seen.has(parsed.playwrightConfig.server)) {
        seen.add(parsed.playwrightConfig.server);
        endpoints.push(parsed);
      }
    }
  }

  const huntedCache = loadCachedHuntedProxiesSync(45);
  for (const hp of huntedCache?.proxies ?? []) {
    if (seen.has(hp.server)) continue;
    seen.add(hp.server);
    endpoints.push({
      proxyId: hp.proxyId,
      maskedEndpoint: hp.maskedEndpoint,
      provider: hp.provider,
      tier: hp.tier,
      country: hp.country,
      asnOrg: hp.asnOrg,
      isUntrustedPublicRelay: true,
      playwrightConfig: { server: hp.server },
    });
  }

  return endpoints;
}

export function hasConfiguredProxyPool(): boolean {
  return getConfiguredProxyPool().length > 0;
}

export function isUnproxiedAzureRunner(): boolean {
  const onGhHosted =
    process.env.GITHUB_ACTIONS === "true" &&
    (process.env.RUNNER_ENVIRONMENT === "github-hosted" || !process.env.RUNNER_ENVIRONMENT);
  return onGhHosted && !hasConfiguredProxyPool();
}

const STRICT_WAF_DOMAINS = /myschool\.ng|assure\.ng/i;

class ProxyPoolManager {
  private pool: ParsedProxyEndpoint[] = [];
  private poolSignature = "";
  private healthById = new Map<string, ProxyHealthRecord>();
  private roundRobinCursor = 0;
  private dirty = false;
  private lastReplenishEpochMs = 0;

  reloadFromSources() {
    const currentPool = getConfiguredProxyPool();
    const sig = currentPool.map((p) => p.proxyId).join(",");
    if (sig === this.poolSignature && currentPool.length === this.pool.length) return;

    this.pool = currentPool;
    this.poolSignature = sig;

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
    for (const [id, memRec] of this.healthById.entries()) {
      savedMap.set(id, memRec);
    }

    this.healthById.clear();
    for (const ep of this.pool) {
      const prev = savedMap.get(ep.proxyId);
      this.healthById.set(ep.proxyId, {
        proxyId: ep.proxyId,
        maskedEndpoint: ep.maskedEndpoint,
        provider: ep.provider,
        tier: ep.tier,
        country: ep.country,
        asnOrg: ep.asnOrg,
        totalRequests: prev?.totalRequests ?? 0,
        successes: prev?.successes ?? 0,
        networkFailures: prev?.networkFailures ?? 0,
        wafBlocks: prev?.wafBlocks ?? 0,
        authErrors: prev?.authErrors ?? 0,
        consecutiveFailures: prev?.consecutiveFailures ?? 0,
        ewmaLatencyMs: prev?.ewmaLatencyMs ?? 1200,
        status: prev?.status ?? "healthy",
        cooldownUntil: prev?.cooldownUntil ?? null,
        lastOutcome: prev?.lastOutcome ?? "verified-ready",
        lastUsedAt: prev?.lastUsedAt ?? null,
      });
    }
    this.dirty = true;
  }

  get size(): number {
    this.reloadFromSources();
    return this.pool.length;
  }

  countAvailableHealthy(): number {
    this.reloadFromSources();
    const nowMs = Date.now();
    let count = 0;
    for (const rec of this.healthById.values()) {
      const wakeMs = rec.cooldownUntil ? Date.parse(rec.cooldownUntil) : 0;
      if ((!wakeMs || nowMs >= wakeMs) && rec.status !== "quarantined") {
        count++;
      }
    }
    return count;
  }

  /**
   * Automatically hunts fresh proxies if the pool is empty or if >=80% of hunted proxies burned out mid-run.
   */
  async ensurePoolReplenished(): Promise<void> {
    this.reloadFromSources();
    const healthyCount = this.countAvailableHealthy();
    const nowMs = Date.now();

    if (healthyCount >= 4) return;
    if (nowMs - this.lastReplenishEpochMs < 8 * 60_000 && this.pool.length > 0) return;

    this.lastReplenishEpochMs = nowMs;
    await huntAndValidateFreeProxies({ forceRefresh: this.pool.length > 0 });
    this.reloadFromSources();
  }

  selectCandidateProxies(maxCount = 4, targetUrl = ""): ParsedProxyEndpoint[] {
    this.reloadFromSources();
    if (this.pool.length === 0) return [];

    const nowMs = Date.now();
    const isStrictTarget = STRICT_WAF_DOMAINS.test(targetUrl);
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
        rec.cooldownUntil = null;
        if (rec.status === "quarantined") rec.status = "degraded";
      }

      const tierBonus =
        ep.tier === "secret_priority"
          ? 0.55
          : ep.tier === "waf_piercer"
            ? isStrictTarget
              ? 0.45
              : 0.2
            : 0;

      const socksBonus = ep.playwrightConfig.server.startsWith("socks5://") ? 0.08 : 0;
      const successRate = rec.totalRequests >= 2 ? rec.successes / rec.totalRequests : 0.8;
      const streakPenalty = rec.consecutiveFailures * 0.3;
      const latencyPenalty = Math.min(0.25, rec.ewmaLatencyMs / 22_000);
      const rotationTieBreaker = (n - rotationRank) / (n * 12);

      const score = successRate + tierBonus + socksBonus - streakPenalty - latencyPenalty + rotationTieBreaker;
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

  recordSuccess(proxyId: string, latencyMs: number, piercedStrictWaf = false) {
    this.reloadFromSources();
    const rec = this.healthById.get(proxyId);
    if (!rec) return;

    rec.totalRequests++;
    rec.successes++;
    rec.consecutiveFailures = 0;
    rec.cooldownUntil = null;
    rec.status = "healthy";
    if (piercedStrictWaf && rec.tier === "verified_https") {
      rec.tier = "waf_piercer";
    }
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
    this.reloadFromSources();
    const rec = this.healthById.get(proxyId);
    if (!rec) return;

    rec.totalRequests++;
    rec.consecutiveFailures++;
    rec.lastUsedAt = new Date().toISOString();

    if (kind === "waf_block") rec.wafBlocks++;
    else if (kind === "proxy_auth") rec.authErrors++;
    else rec.networkFailures++;

    // Fast quarantine on free relays so dead/burned IPs step aside immediately for the next healthy relay
    let cooldownMinutes = 0;
    if (kind === "proxy_auth" || detailStatus === 407) {
      cooldownMinutes = 60;
      rec.status = "quarantined";
    } else if (rec.consecutiveFailures === 1) {
      cooldownMinutes = kind === "network_error" ? 2 : 1;
      rec.status = "degraded";
    } else if (rec.consecutiveFailures === 2) {
      cooldownMinutes = 8;
      rec.status = "quarantined";
    } else {
      cooldownMinutes = 35;
      rec.status = "quarantined";
    }

    rec.cooldownUntil =
      cooldownMinutes > 0 ? new Date(Date.now() + cooldownMinutes * 60_000).toISOString() : null;
    rec.lastOutcome = `${kind}${detailStatus ? ` (HTTP ${detailStatus})` : ""} -> next proxy (${cooldownMinutes}m cooldown)`;
    this.dirty = true;

    console.warn(`[ProxyRotator] ${rec.proxyId} [${rec.provider}|${rec.maskedEndpoint}] ${rec.lastOutcome}`);
  }

  flushToDiskSync() {
    this.reloadFromSources();
    if (this.pool.length === 0 && !fs.existsSync(PROXY_HEALTH_PATH)) return;
    if (!this.dirty && fs.existsSync(PROXY_HEALTH_PATH)) return;

    const ledger = this.getSummary();
    fs.mkdirSync(path.dirname(PROXY_HEALTH_PATH), { recursive: true });
    fs.writeFileSync(PROXY_HEALTH_PATH, JSON.stringify(ledger, null, 2) + "\n", "utf8");
    this.dirty = false;
  }

  getSummary(): ProxyHealthLedger {
    this.reloadFromSources();
    const proxies = Array.from(this.healthById.values());
    const byProvider: Record<string, number> = {};
    let wafPiercerCount = 0;
    for (const p of proxies) {
      byProvider[p.provider] = (byProvider[p.provider] ?? 0) + 1;
      if (p.tier === "waf_piercer" || p.tier === "secret_priority") wafPiercerCount++;
    }
    return {
      updatedAt: new Date().toISOString(),
      poolSize: this.pool.length,
      wafPiercerCount,
      byProvider,
      roundRobinCursor: this.roundRobinCursor,
      proxies,
    };
  }
}

export const proxyPoolManager = new ProxyPoolManager();

export async function ensureProxyPoolReady(): Promise<void> {
  await proxyPoolManager.ensurePoolReplenished();
  proxyPoolManager.flushToDiskSync();
}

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

function getHostThreshold(): number {
  // Give multi-proxy rotation 4 full URL strikes before opening host circuit breaker
  return hasConfiguredProxyPool() ? 4 : 2;
}

function getHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return url;
  }
}

export function isHostCircuitOpen(url: string): boolean {
  return (hostBlockStrikes.get(getHost(url)) ?? 0) >= getHostThreshold();
}

function recordHostOutcome(url: string, blocked: boolean) {
  const host = getHost(url);
  const threshold = getHostThreshold();
  if (blocked) {
    const next = (hostBlockStrikes.get(host) ?? 0) + 1;
    hostBlockStrikes.set(host, next);
    if (next === threshold) {
      console.warn(
        `[CircuitBreaker] Tripped for ${host} after ${next} consecutive multi-proxy blocks — pausing ${host} until next proxy refresh.`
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
      ...(usePerContextProxy ? { proxy: { server: "http://per-context" } } : {}),
    });
  }
  return sharedBrowser;
}

async function performFastHttpGet(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  proxy?: ParsedProxyEndpoint
): Promise<{ status: number; text: string; headersMap: Record<string, string> }> {
  // Refuse plaintext http:// target URLs over public relays so operators cannot inspect or alter traffic
  if (proxy?.isUntrustedPublicRelay && !url.toLowerCase().startsWith("https://")) {
    throw new Error("Refusing non-HTTPS target URL over public proxy relay");
  }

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
    // Enforce strict TLS certificate verification on public relays to prevent MITM tampering
    ignoreHTTPSErrors: !proxy.isUntrustedPublicRelay,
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

export async function fetchHtmlWithFallback(
  url: string,
  options: { timeoutMs?: number; allowPlaywrightFallback?: boolean; adapterName?: string } = {}
): Promise<{ html: string | null; blocked: boolean; status: number; circuitOpen?: boolean }> {
  if (isHostCircuitOpen(url)) {
    return { html: null, blocked: true, status: 403, circuitOpen: true };
  }

  await proxyPoolManager.ensurePoolReplenished();

  const cfg = loadRuntimeConfigSync();
  const ua = USER_AGENT_POOL[cfg.userAgentIndex % USER_AGENT_POOL.length];
  const allowPlaywright = options.allowPlaywrightFallback ?? true;
  const forcePlaywright =
    Boolean(options.adapterName) && cfg.forcePlaywrightAdapters.includes(options.adapterName!);
  const isStrictTarget = STRICT_WAF_DOMAINS.test(url);

  const candidates = proxyPoolManager.selectCandidateProxies(4, url);
  // Append direct fallback (`undefined`) ONLY for non-strict hosts when public proxies drop with network errors
  const slots: Array<ParsedProxyEndpoint | undefined> =
    candidates.length > 0
      ? isStrictTarget
        ? candidates
        : [...candidates, undefined]
      : [undefined];

  let lastStatus = 0;

  if (!forcePlaywright) {
    for (const proxy of slots) {
      // Snappy 9.5s timeout per proxy so dead relays fail over to the next proxy rapidly
      const attemptTimeoutMs = proxy ? Math.min(options.timeoutMs ?? 9_500, 9_500) : (options.timeoutMs ?? 18_000);
      const t0 = Date.now();
      try {
        const res = await performFastHttpGet(
          url,
          {
            "User-Agent": ua,
            Accept: "text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-NG,en-US;q=0.9,en;q=0.8",
          },
          attemptTimeoutMs,
          proxy
        );
        lastStatus = res.status;

        if (res.status === 407 && proxy) {
          proxyPoolManager.recordFailure(proxy.proxyId, "proxy_auth", 407);
          continue;
        }
        if (res.status === 404) {
          if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0, isStrictTarget);
          recordHostOutcome(url, false);
          return { html: null, blocked: false, status: 404 };
        }
        if (res.status >= 200 && res.status < 300 && !isWafChallengeOrBlock(res.status, res.text)) {
          if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0, isStrictTarget);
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

  const browserCandidates = proxyPoolManager.selectCandidateProxies(
    Math.min(3, Math.max(1, proxyPoolManager.size)),
    url
  );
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
        ignoreHTTPSErrors: proxy ? !proxy.isUntrustedPublicRelay : true,
        ...(proxy ? { proxy: proxy.playwrightConfig } : {}),
      });
      await context.addInitScript(() => {
        Object.defineProperty(navigator, "webdriver", { get: () => false });
      });

      const page = await context.newPage();
      const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: proxy ? 18_000 : 28_000 });
      await page.waitForTimeout(Math.max(1500, cfg.requestDelayMs));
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
        if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0, isStrictTarget);
        recordHostOutcome(url, false);
        return { html: null, blocked: false, status: 404 };
      }
      if (isWafChallengeOrBlock(status, html)) {
        if (proxy) proxyPoolManager.recordFailure(proxy.proxyId, "waf_block", status);
        continue;
      }

      if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0, isStrictTarget);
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

export async function fetchJsonWithHeaders<T = any>(
  url: string,
  extraHeaders: Record<string, string> = {},
  adapterName?: string
): Promise<{ data: T | null; headers: Headers | null; status: number; blocked: boolean; circuitOpen?: boolean }> {
  if (isHostCircuitOpen(url)) {
    return { data: null, headers: null, status: 403, blocked: true, circuitOpen: true };
  }

  await proxyPoolManager.ensurePoolReplenished();

  const cfg = loadRuntimeConfigSync();
  const ua = USER_AGENT_POOL[cfg.userAgentIndex % USER_AGENT_POOL.length];
  const forcePlaywright =
    Boolean(adapterName) && cfg.forcePlaywrightAdapters.includes(adapterName!);
  const isStrictTarget = STRICT_WAF_DOMAINS.test(url);

  const candidates = proxyPoolManager.selectCandidateProxies(4, url);
  const slots: Array<ParsedProxyEndpoint | undefined> =
    candidates.length > 0
      ? isStrictTarget
        ? candidates
        : [...candidates, undefined]
      : [undefined];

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
          proxy ? 10_000 : 20_000,
          proxy
        );
        lastStatus = res.status;

        if (res.status === 407 && proxy) {
          proxyPoolManager.recordFailure(proxy.proxyId, "proxy_auth", 407);
          continue;
        }
        if (res.status === 400 || res.status === 404) {
          if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0, isStrictTarget);
          recordHostOutcome(url, false);
          return { data: null, headers: new Headers(res.headersMap), status: res.status, blocked: false };
        }
        if (res.status >= 200 && res.status < 300 && !isWafChallengeOrBlock(res.status, res.text)) {
          const parsed = JSON.parse(res.text) as T;
          if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0, isStrictTarget);
          recordHostOutcome(url, false);
          return { data: parsed, headers: new Headers(res.headersMap), status: res.status, blocked: false };
        }
        if (proxy) proxyPoolManager.recordFailure(proxy.proxyId, "waf_block", res.status);
      } catch {
        if (proxy) proxyPoolManager.recordFailure(proxy.proxyId, "network_error");
      }
    }
  }

  const browserCandidates = proxyPoolManager.selectCandidateProxies(
    Math.min(3, Math.max(1, proxyPoolManager.size)),
    url
  );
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
        ignoreHTTPSErrors: proxy ? !proxy.isUntrustedPublicRelay : true,
        ...(proxy ? { proxy: proxy.playwrightConfig } : {}),
      });
      await context.addInitScript(() => {
        Object.defineProperty(navigator, "webdriver", { get: () => false });
      });

      const page = await context.newPage();
      const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: proxy ? 18_000 : 28_000 });
      await page.waitForTimeout(1500);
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
        if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0, isStrictTarget);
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
      if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0, isStrictTarget);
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

export async function fetchBinaryBuffer(url: string, timeoutMs = 12_000): Promise<Buffer | null> {
  const cfg = loadRuntimeConfigSync();
  const ua = USER_AGENT_POOL[cfg.userAgentIndex % USER_AGENT_POOL.length];
  const candidates = proxyPoolManager.selectCandidateProxies(3, url);
  const slots: Array<ParsedProxyEndpoint | undefined> =
    candidates.length > 0 ? [...candidates, undefined] : [undefined];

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

    if (proxy.isUntrustedPublicRelay && !url.toLowerCase().startsWith("https://")) {
      continue;
    }

    const reqCtx = await playwrightRequest.newContext({
      proxy: proxy.playwrightConfig,
      extraHTTPHeaders: { "User-Agent": ua },
      ignoreHTTPSErrors: !proxy.isUntrustedPublicRelay,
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
