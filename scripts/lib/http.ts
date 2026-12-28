import { Browser, chromium } from "playwright";

export const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

let sharedBrowser: Browser | null = null;

/**
 * Shared HTTP fetcher across all HTML/WP-REST harvesters.
 * Uses fast native fetch() first, and transparently falls back to headless Playwright Chromium
 * if an upstream site presents a Cloudflare / JS browser verification challenge.
 */
export async function fetchHtmlWithFallback(
  url: string,
  options: { timeoutMs?: number; allowPlaywrightFallback?: boolean } = {}
): Promise<{ html: string | null; blocked: boolean; status: number }> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const allowPlaywright = options.allowPlaywrightFallback ?? true;

  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": BROWSER_UA,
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

  if (!allowPlaywright) {
    return { html: null, blocked: true, status: 0 };
  }

  try {
    if (!sharedBrowser) {
      sharedBrowser = await chromium.launch({ headless: true });
    }
    const context = await sharedBrowser.newContext({ userAgent: BROWSER_UA });
    const page = await context.newPage();
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(1500);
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
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": BROWSER_UA,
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
