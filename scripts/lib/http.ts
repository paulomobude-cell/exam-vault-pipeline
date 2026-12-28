import fs from "node:fs";
import path from "node:path";
import { Browser, chromium } from "playwright";

export const USER_AGENT_POOL = [
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
];

export interface RuntimeConfig {
  updatedAt: string;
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

export function loadRuntimeConfigSync(): RuntimeConfig {
  try {
    const raw = fs.readFileSync(path.resolve("vault/ledger/runtime-config.json"), "utf8");
    const parsed = JSON.parse(raw) as Partial<RuntimeConfig>;
    return {
      updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      continuousLoopEnabled: parsed.continuousLoopEnabled ?? true,
      loopBreakSeconds: parsed.loopBreakSeconds ?? 60,
      idleBreakSeconds: parsed.idleBreakSeconds ?? 300,
      userAgentIndex: parsed.userAgentIndex ?? 0,
      requestDelayMs: parsed.requestDelayMs ?? 600,
      maxPagesPerAdapter: parsed.maxPagesPerAdapter ?? 60,
      forcePlaywrightAdapters: parsed.forcePlaywrightAdapters ?? [],
      adapterPriorityOrder: parsed.adapterPriorityOrder ?? [
        "inbox",
        "github-datasets",
        "passnownow",
        "assure",
        "nigerian-scholars",
        "public-classroom",
      ],
      lastTuningAction: parsed.lastTuningAction ?? "Default config",
    };
  } catch {
    return {
      updatedAt: new Date().toISOString(),
      continuousLoopEnabled: true,
      loopBreakSeconds: 60,
      idleBreakSeconds: 300,
      userAgentIndex: 0,
      requestDelayMs: 600,
      maxPagesPerAdapter: 60,
      forcePlaywrightAdapters: [],
      adapterPriorityOrder: [
        "inbox",
        "github-datasets",
        "passnownow",
        "assure",
        "nigerian-scholars",
        "public-classroom",
      ],
      lastTuningAction: "Default fallback config",
    };
  }
}

const WAF_BLOCK_PATTERNS =
  /Just a moment\.\.\.|cf-browser-verification|cf-turnstile|_cf_chl_opt|challenge-platform|Attention Required!|Verify you are human|Access denied|sucuri_cloudproxy_js|Checking your browser/i;

export function isWafChallengeOrBlock(status: number, bodyText: string): boolean {
  if (status === 401 || status === 403 || status === 429 || status === 503) return true;
  if (WAF_BLOCK_PATTERNS.test(bodyText)) return true;
  return false;
}

let sharedBrowser: Browser | null = null;

async function getStealthBrowser(): Promise<Browser> {
  if (!sharedBrowser) {
    sharedBrowser = await chromium.launch({
      headless: true,
      args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
    });
  }
  return sharedBrowser;
}

/**
 * Shared HTTP fetcher wired to vault/ledger/runtime-config.json.
 * Accurately flags HTTP 403/429/503 and Cloudflare Turnstile pages as `blocked: true`
 * so cursors are never falsely marked 'completed' on datacenter IP challenges.
 */
export async function fetchHtmlWithFallback(
  url: string,
  options: { timeoutMs?: number; allowPlaywrightFallback?: boolean; adapterName?: string } = {}
): Promise<{ html: string | null; blocked: boolean; status: number }> {
  const cfg = loadRuntimeConfigSync();
  const ua = USER_AGENT_POOL[cfg.userAgentIndex % USER_AGENT_POOL.length];
  const timeoutMs = options.timeoutMs ?? 20_000;
  const allowPlaywright = options.allowPlaywrightFallback ?? true;
  const forcePlaywright =
    Boolean(options.adapterName) && cfg.forcePlaywrightAdapters.includes(options.adapterName!);

  if (!forcePlaywright) {
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": ua,
          Accept: "text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-NG,en-US;q=0.9,en;q=0.8",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.status === 404) return { html: null, blocked: false, status: 404 };
      const text = await res.text();
      if (res.ok && !isWafChallengeOrBlock(res.status, text)) {
        return { html: text, blocked: false, status: res.status };
      }
    } catch {
      // Fall through to Playwright Chromium fallback
    }
  }

  if (!allowPlaywright) {
    return { html: null, blocked: true, status: 0 };
  }

  try {
    const browser = await getStealthBrowser();
    const context = await browser.newContext({
      userAgent: ua,
      viewport: { width: 1366, height: 768 },
      locale: "en-NG",
    });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => false });
    });
    const page = await context.newPage();
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(Math.max(1800, cfg.requestDelayMs));
    const html = await page.content();
    const status = resp?.status() ?? 200;
    await context.close();

    if (status === 404) return { html: null, blocked: false, status: 404 };
    if (isWafChallengeOrBlock(status, html)) {
      return { html: null, blocked: true, status };
    }
    return { html, blocked: false, status };
  } catch {
    return { html: null, blocked: true, status: 0 };
  }
}

/**
 * Fetches JSON (such as WordPress /wp-json/wp/v2/posts) via native fetch first,
 * falling back to headless Chromium if an upstream WAF blocks Node's TLS fingerprint.
 */
export async function fetchJsonWithHeaders<T = any>(
  url: string,
  extraHeaders: Record<string, string> = {},
  adapterName?: string
): Promise<{ data: T | null; headers: Headers | null; status: number; blocked: boolean }> {
  const cfg = loadRuntimeConfigSync();
  const ua = USER_AGENT_POOL[cfg.userAgentIndex % USER_AGENT_POOL.length];
  const forcePlaywright = Boolean(adapterName) && cfg.forcePlaywrightAdapters.includes(adapterName!);

  if (!forcePlaywright) {
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": ua,
          Accept: "application/json,text/plain,*/*",
          ...extraHeaders,
        },
        signal: AbortSignal.timeout(25_000),
      });
      if (res.status === 400 || res.status === 404) {
        return { data: null, headers: res.headers, status: res.status, blocked: false };
      }
      const rawText = await res.text();
      if (res.ok && !isWafChallengeOrBlock(res.status, rawText)) {
        return { data: JSON.parse(rawText) as T, headers: res.headers, status: res.status, blocked: false };
      }
    } catch {
      // Fall through to Playwright JSON extraction
    }
  }

  try {
    const browser = await getStealthBrowser();
    const context = await browser.newContext({
      userAgent: ua,
      viewport: { width: 1366, height: 768 },
      locale: "en-NG",
    });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => false });
    });
    const page = await context.newPage();
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(1500);
    const status = resp?.status() ?? 200;
    if (status === 400 || status === 404) {
      await context.close();
      return { data: null, headers: null, status, blocked: false };
    }
    const bodyText = await page.evaluate(() => document.body?.innerText ?? "");
    await context.close();

    if (isWafChallengeOrBlock(status, bodyText)) {
      return { data: null, headers: null, status, blocked: true };
    }
    const parsed = JSON.parse(bodyText.trim()) as T;
    return { data: parsed, headers: null, status, blocked: false };
  } catch {
    return { data: null, headers: null, status: 0, blocked: true };
  }
}

export async function closeSharedBrowser() {
  if (sharedBrowser) {
    await sharedBrowser.close().catch(() => {});
    sharedBrowser = null;
  }
}
