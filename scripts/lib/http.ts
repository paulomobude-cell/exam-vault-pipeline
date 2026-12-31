import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Browser, chromium, request as playwrightRequest } from "playwright";
import {
  hasExpectedTargetDom,
  HUNTED_POOL_TMP_PATH,
  huntAndValidateFreeProxies,
  isTrueWafInterstitial,
  loadCachedHuntedProxiesSync,
  ProxyTier,
} from "./proxy-hunter.js";
import { HostCircuitBreaker } from "./waf-circuit.js";
import { fetchWaybackRawHtml } from "./archive-first-fetch.js";

const persistentBreaker = new HostCircuitBreaker();
persistentBreaker.loadSync();

export const USER_AGENT_POOL = [
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
];

export interface RuntimeConfig {
  updatedAt: string;
  cleanRevision?: string;
  alocpackRepairRev?: string;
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
  "ng-qbanks",
  "huggingface-datasets",
  "global-exams",
  "smartest-ng",
  "kuulchat-wassce",
  "ghlearner-wassce",
  "acadmate-ng",
  "github-datasets",
  "schoolngr",
  "public-classroom",
  "wp-portals",
  "passnownow",
  "myschoolgist",
  "assure",
];

const AUTO_INJECT_WAVE3_ADAPTERS = [
  "ng-qbanks",
  "huggingface-datasets",
  "global-exams",
  "smartest-ng",
  "kuulchat-wassce",
  "ghlearner-wassce",
  "acadmate-ng",
  "schoolngr",
];

export function loadRuntimeConfigSync(): RuntimeConfig {
  try {
    const raw = fs.readFileSync(path.resolve("vault/ledger/runtime-config.json"), "utf8");
    const parsed = JSON.parse(raw) as Partial<RuntimeConfig>;
    const order = (parsed.adapterPriorityOrder ?? DEFAULT_ADAPTER_ORDER).filter(
      (a) => a !== "nigerian-scholars"
    );
    const insertBase = order.indexOf("inbox") >= 0 ? order.indexOf("inbox") + 1 : 0;
    let offset = 0;
    for (const adapter of AUTO_INJECT_WAVE3_ADAPTERS) {
      if (!order.includes(adapter)) {
        order.splice(insertBase + offset, 0, adapter);
        offset++;
      }
    }
    return {
      updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      cleanRevision: parsed.cleanRevision,
      alocpackRepairRev: parsed.alocpackRepairRev,
      proxyHunterBootstrapRev: parsed.proxyHunterBootstrapRev,
      continuousLoopEnabled: parsed.continuousLoopEnabled ?? true,
      loopBreakSeconds: parsed.loopBreakSeconds ?? 60,
      idleBreakSeconds: parsed.idleBreakSeconds ?? 300,
      userAgentIndex: parsed.userAgentIndex ?? 0,
      requestDelayMs: parsed.requestDelayMs ?? 650,
      maxPagesPerAdapter: parsed.maxPagesPerAdapter ?? 60,
      forcePlaywrightAdapters: parsed.forcePlaywrightAdapters ?? [],
      adapterPriorityOrder: order,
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

  resetPoisonedHistorySync() {
    this.pool = [];
    this.poolSignature = "";
    this.healthById.clear();
    try {
      fs.unlinkSync(PROXY_HEALTH_PATH);
    } catch {
      // Ignore if absent
    }
    try {
      fs.unlinkSync(HUNTED_POOL_TMP_PATH);
    } catch {
      // Ignore if absent
    }
  }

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
        ewmaLatencyMs: prev?.ewmaLatencyMs ?? 1500,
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

  async ensurePoolReplenished(): Promise<void> {
    this.reloadFromSources();
    const healthyCount = this.countAvailableHealthy();
    const nowMs = Date.now();

    if (healthyCount >= 3) return;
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
          ? 0.6
          : ep.tier === "waf_piercer"
            ? isStrictTarget
              ? 0.5
              : 0.25
            : 0;

      const successRate = rec.totalRequests >= 2 ? rec.successes / rec.totalRequests : 0.8;
      const streakPenalty = rec.consecutiveFailures * 0.3;
      const latencyPenalty = Math.min(0.25, rec.ewmaLatencyMs / 25_000);
      const rotationTieBreaker = (n - rotationRank) / (n * 12);

      const score = successRate + tierBonus - streakPenalty - latencyPenalty + rotationTieBreaker;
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
    kind: "waf_block" | "captive_200" | "network_error" | "proxy_auth",
    detailStatus?: number
  ) {
    this.reloadFromSources();
    const rec = this.healthById.get(proxyId);
    if (!rec) return;

    rec.totalRequests++;
    rec.consecutiveFailures++;
    rec.lastUsedAt = new Date().toISOString();

    if (kind === "waf_block" || kind === "captive_200") rec.wafBlocks++;
    else if (kind === "proxy_auth") rec.authErrors++;
    else rec.networkFailures++;

    let cooldownMinutes = 0;
    if (kind === "proxy_auth" || detailStatus === 407) {
      cooldownMinutes = 60;
      rec.status = "quarantined";
    } else if (kind === "captive_200") {
      // Immediately quarantine captive/challenge HTTP-200 relays so they cannot poison cursors
      cooldownMinutes = 35;
      rec.status = "quarantined";
      if (rec.tier === "waf_piercer") rec.tier = "verified_https";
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

export function isWafChallengeOrBlock(status: number, bodyText: string, targetUrl?: string): boolean {
  if (isTrueWafInterstitial(status, bodyText)) return true;
  if (targetUrl && status >= 200 && status < 300 && !hasExpectedTargetDom(targetUrl, status, bodyText)) {
    return true;
  }
  return false;
}

const hostBlockStrikes = new Map<string, number>();

function getHostThreshold(): number {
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
  return (hostBlockStrikes.get(getHost(url)) ?? 0) >= getHostThreshold() || persistentBreaker.isOpen(url);
}

export function recordHostOutcome(url: string, blocked: boolean) {
  const host = getHost(url);
  const threshold = getHostThreshold();
  if (blocked) {
    const next = (hostBlockStrikes.get(host) ?? 0) + 1;
    hostBlockStrikes.set(host, next);
    if (next === threshold) {
      persistentBreaker.recordOutcome(url, "waf_block", 403, `tripped_after_${next}_blocks`);
      persistentBreaker.flushSync();
      console.warn(
        `[CircuitBreaker] Tripped for ${host} after ${next} consecutive multi-proxy blocks — pausing ${host} until next cooldown window.`
      );
    }
  } else {
    hostBlockStrikes.set(host, 0);
    persistentBreaker.recordOutcome(url, "ok", 200);
  }
}

let sharedBrowser: Browser | null = null;
let sharedBrowserKey = "";

async function getStealthBrowserForProxy(proxy?: ParsedProxyEndpoint): Promise<{
  browser: Browser;
  needsContextProxy: boolean;
}> {
  const isSocks = Boolean(proxy?.playwrightConfig.server.startsWith("socks"));
  const desiredKey = !proxy
    ? "direct"
    : isSocks
      ? `socks:${proxy.playwrightConfig.server}`
      : "http-per-context";

  if (sharedBrowser && sharedBrowserKey !== desiredKey) {
    await sharedBrowser.close().catch(() => {});
    sharedBrowser = null;
  }

  if (!sharedBrowser) {
    sharedBrowserKey = desiredKey;
    sharedBrowser = await chromium.launch({
      headless: true,
      args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
      ...(desiredKey === "http-per-context"
        ? { proxy: { server: "http://per-context" } }
        : isSocks && proxy
          ? { proxy: proxy.playwrightConfig }
          : {}),
    });
  }

  return {
    browser: sharedBrowser,
    needsContextProxy: Boolean(proxy) && !isSocks,
  };
}

async function performFastHttpGet(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  proxy?: ParsedProxyEndpoint
): Promise<{ status: number; text: string; headersMap: Record<string, string> }> {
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

  const isStrictTarget = STRICT_WAF_DOMAINS.test(url);
  if (isStrictTarget) {
    await proxyPoolManager.ensurePoolReplenished();
  }

  const cfg = loadRuntimeConfigSync();
  const ua = USER_AGENT_POOL[cfg.userAgentIndex % USER_AGENT_POOL.length];
  const allowPlaywright = options.allowPlaywrightFallback ?? true;
  const forcePlaywright =
    Boolean(options.adapterName) && cfg.forcePlaywrightAdapters.includes(options.adapterName!);

  const candidates = isStrictTarget
    ? proxyPoolManager.selectCandidateProxies(4, url)
    : proxyPoolManager.selectCandidateProxies(2, url);

  const slots: Array<ParsedProxyEndpoint | undefined> = isStrictTarget
    ? candidates.length > 0
      ? candidates
      : [undefined]
    : [undefined, ...candidates];

  let lastStatus = 0;

  if (!forcePlaywright) {
    for (const proxy of slots) {
      const attemptTimeoutMs = proxy ? Math.max(options.timeoutMs ?? 17_000, 17_000) : (options.timeoutMs ?? 18_000);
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
        if (res.status >= 200 && res.status < 300) {
          const trueInterstitial = isTrueWafInterstitial(res.status, res.text);
          const validDom = !trueInterstitial && hasExpectedTargetDom(url, res.status, res.text);
          if (validDom) {
            if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0, isStrictTarget);
            recordHostOutcome(url, false);
            return { html: res.text, blocked: false, status: res.status };
          }
          if (proxy) {
            proxyPoolManager.recordFailure(
              proxy.proxyId,
              trueInterstitial ? "waf_block" : "captive_200",
              res.status
            );
          }
          continue;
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
  const browserSlots: Array<ParsedProxyEndpoint | undefined> = isStrictTarget
    ? browserCandidates.length > 0
      ? browserCandidates
      : [undefined]
    : [undefined, ...browserCandidates.slice(0, 1)];

  for (const proxy of browserSlots) {
    const t0 = Date.now();
    let context: Awaited<ReturnType<Browser["newContext"]>> | null = null;
    try {
      const { browser, needsContextProxy } = await getStealthBrowserForProxy(proxy);
      context = await browser.newContext({
        userAgent: ua,
        viewport: { width: 1366, height: 768 },
        locale: "en-NG",
        ignoreHTTPSErrors: proxy ? !proxy.isUntrustedPublicRelay : true,
        ...(needsContextProxy && proxy ? { proxy: proxy.playwrightConfig } : {}),
      });
      await context.addInitScript(() => {
        Object.defineProperty(navigator, "webdriver", { get: () => false });
      });

      const page = await context.newPage();
      const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 24_000 });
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

      const trueInterstitial = isTrueWafInterstitial(status, html);
      const validDom = status >= 200 && status < 300 && !trueInterstitial && hasExpectedTargetDom(url, status, html);
      if (!validDom) {
        if (proxy) {
          proxyPoolManager.recordFailure(
            proxy.proxyId,
            status >= 200 && status < 300 && !trueInterstitial ? "captive_200" : "waf_block",
            status
          );
        }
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

  if (isStrictTarget && !persistentBreaker.isOpen("https://web.archive.org/cdx/search/cdx")) {
    const archivedHtml = await fetchWaybackRawHtml(url, persistentBreaker);
    persistentBreaker.flushSync();
    if (archivedHtml && hasExpectedTargetDom(url, 200, archivedHtml)) {
      return { html: archivedHtml, blocked: false, status: 200 };
    }
  }

  recordHostOutcome(url, true);
  return { html: null, blocked: true, status: lastStatus };
}

export async function fetchJsonWithHeaders<T = any>(
  url: string,
  extraHeaders: Record<string, string> = {},
  adapterName?: string,
  options: { allowPlaywrightFallback?: boolean } = {}
): Promise<{ data: T | null; headers: Headers | null; status: number; blocked: boolean; circuitOpen?: boolean }> {
  if (isHostCircuitOpen(url)) {
    return { data: null, headers: null, status: 403, blocked: true, circuitOpen: true };
  }

  const isStrictTarget = STRICT_WAF_DOMAINS.test(url);
  if (isStrictTarget) {
    await proxyPoolManager.ensurePoolReplenished();
  }

  const cfg = loadRuntimeConfigSync();
  const ua = USER_AGENT_POOL[cfg.userAgentIndex % USER_AGENT_POOL.length];
  const forcePlaywright =
    Boolean(adapterName) && cfg.forcePlaywrightAdapters.includes(adapterName!);

  const candidates = isStrictTarget
    ? proxyPoolManager.selectCandidateProxies(4, url)
    : proxyPoolManager.selectCandidateProxies(2, url);

  const slots: Array<ParsedProxyEndpoint | undefined> = isStrictTarget
    ? candidates.length > 0
      ? candidates
      : [undefined]
    : [undefined, ...candidates];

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
          18_000,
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
        if (res.status >= 200 && res.status < 300 && !isWafChallengeOrBlock(res.status, res.text, url)) {
          const parsed = JSON.parse(res.text) as T;
          if (proxy) proxyPoolManager.recordSuccess(proxy.proxyId, Date.now() - t0, isStrictTarget);
          recordHostOutcome(url, false);
          return { data: parsed, headers: new Headers(res.headersMap), status: res.status, blocked: false };
        }
        if (proxy) {
          proxyPoolManager.recordFailure(
            proxy.proxyId,
            res.status >= 200 && res.status < 300 ? "captive_200" : "waf_block",
            res.status
          );
        }
      } catch {
        if (proxy) proxyPoolManager.recordFailure(proxy.proxyId, "network_error");
      }
    }
  }

  if (options.allowPlaywrightFallback === false) {
    recordHostOutcome(url, true);
    return { data: null, headers: null, status: lastStatus, blocked: true };
  }

  const browserCandidates = proxyPoolManager.selectCandidateProxies(
    Math.min(2, Math.max(1, proxyPoolManager.size)),
    url
  );
  const browserSlots: Array<ParsedProxyEndpoint | undefined> = isStrictTarget
    ? browserCandidates.length > 0
      ? browserCandidates
      : [undefined]
    : [undefined, ...browserCandidates.slice(0, 1)];

  for (const proxy of browserSlots) {
    const t0 = Date.now();
    let context: Awaited<ReturnType<Browser["newContext"]>> | null = null;
    try {
      const { browser, needsContextProxy } = await getStealthBrowserForProxy(proxy);
      context = await browser.newContext({
        userAgent: ua,
        viewport: { width: 1366, height: 768 },
        locale: "en-NG",
        ignoreHTTPSErrors: proxy ? !proxy.isUntrustedPublicRelay : true,
        ...(needsContextProxy && proxy ? { proxy: proxy.playwrightConfig } : {}),
      });
      await context.addInitScript(() => {
        Object.defineProperty(navigator, "webdriver", { get: () => false });
      });

      const page = await context.newPage();
      const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 24_000 });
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

      if (isWafChallengeOrBlock(status, bodyText, url)) {
        if (proxy) {
          proxyPoolManager.recordFailure(
            proxy.proxyId,
            status >= 200 && status < 300 ? "captive_200" : "waf_block",
            status
          );
        }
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

export async function fetchBinaryBuffer(url: string, timeoutMs = 15_000): Promise<Buffer | null> {
  const cfg = loadRuntimeConfigSync();
  const ua = USER_AGENT_POOL[cfg.userAgentIndex % USER_AGENT_POOL.length];
  let referer = "";
  try {
    referer = `${new URL(url).origin}/`;
  } catch {
    return null;
  }
  const imgHeaders: Record<string, string> = {
    "User-Agent": ua,
    Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    Referer: referer,
  };
  const isStrictTarget = STRICT_WAF_DOMAINS.test(url);
  const candidates = isStrictTarget ? proxyPoolManager.selectCandidateProxies(2, url) : [];
  const slots: Array<ParsedProxyEndpoint | undefined> = isStrictTarget
    ? [...candidates, undefined]
    : [undefined];

  for (const proxy of slots) {
    const t0 = Date.now();
    if (!proxy) {
      try {
        const res = await fetch(url, {
          headers: imgHeaders,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return null;
        const ct = (res.headers.get("content-type") ?? "").toLowerCase();
        if (ct.includes("text/html") || ct.includes("application/json")) return null;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 150) return null;
        return buf;
      } catch {
        continue;
      }
    }

    if (proxy.isUntrustedPublicRelay && !url.toLowerCase().startsWith("https://")) {
      continue;
    }

    const reqCtx = await playwrightRequest.newContext({
      proxy: proxy.playwrightConfig,
      extraHTTPHeaders: imgHeaders,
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
        const ct = (res.headers()["content-type"] ?? "").toLowerCase();
        if (ct.includes("text/html") || ct.includes("application/json")) return null;
        const buf = await res.body();
        if (buf.length < 150) return null;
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
  persistentBreaker.flushSync();
  if (sharedBrowser) {
    await sharedBrowser.close().catch(() => {});
    sharedBrowser = null;
  }
}
