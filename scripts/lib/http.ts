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
    return JSON.parse(raw) as RuntimeConfig;
  } catch {
    return {
      updatedAt: new Date().toISOString(),
      userAgentIndex: 0,
      requestDelayMs: 450,
      maxPagesPerAdapter: 60,
      forcePlaywrightAdapters: [],
      adapterPriorityOrder: [
        "inbox",
        "github-datasets",
        "assure",
        "passnownow",
        "nigerian-scholars",
        "public-classroom",
      ],
      lastTuningAction: "Default fallback config",
    };
  }
}

let sharedBrowser: Browser | null = null;

/**
 * Shared HTTP fetcher wired to vault/ledger/runtime-config.json so the hourly self-tuner
 * can rotate User-Agents, adjust polite delays, or force Playwright Chromium per adapter.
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
      if (res.ok) {
        const text = await res.text();
        if (!text.includes("Just a moment...") && !text.includes("cf-browser-verification")) {
          return { html: text, blocked: false, status: res.status };
        }
      }
    } catch {
      // Fall through to Playwright Chromium fallback
    }
  }

  if (!allowPlaywright) {
    return { html: null, blocked: true, status: 0 };
  }

  try {
    if (!sharedBrowser) {
      sharedBrowser = await chromium.launch({ headless: true });
    }
    const context = await sharedBrowser.newContext({ userAgent: ua });
    const page = await context.newPage();
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(Math.max(1200, cfg.requestDelayMs));
    const html = await page.content();
    const status = resp?.status() ?? 200;
    await context.close();

    if (status === 404) return { html: null, blocked: false, status: 404 };
    if (html.includes("Just a moment...") || html.includes("Access denied")) {
      return { html: null, blocked: true, status };
    }
    return { html, blocked: false, status };
  } catch {
    return { html: null, blocked: true, status: 0 };
  }
}

export async function fetchJsonWithHeaders<T = any>(
  url: string,
  extraHeaders: Record<string, string> = {}
): Promise<{ data: T | null; headers: Headers | null; status: number }> {
  const cfg = loadRuntimeConfigSync();
  const ua = USER_AGENT_POOL[cfg.userAgentIndex % USER_AGENT_POOL.length];
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": ua,
        Accept: "application/json",
        ...extraHeaders,
      },
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) return { data: null, headers: res.headers, status: res.status };
    const data = (await res.json()) as T;
    return { data, headers: res.headers, status: res.status };
  } catch {
    return { data: null, headers: null, status: 0 };
  }
}

export async function closeSharedBrowser() {
  if (sharedBrowser) {
    await sharedBrowser.close().catch(() => {});
    sharedBrowser = null;
  }
}
