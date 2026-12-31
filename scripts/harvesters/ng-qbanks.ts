import * as cheerio from "cheerio";
import pLimit from "p-limit";
import { Browser, BrowserContext, chromium } from "playwright";
import { CrawlCursorEntry, ExamBody, RawHarvestedQuestion } from "../lib/types.js";
import { isUnproxiedAzureRunner, USER_AGENT_POOL } from "../lib/http.js";
import { cleanHtmlFragmentToMd, normalizeExamBody, normalizeSubjectCode } from "../lib/normalize.js";
import { loadCursors, saveCursors, VaultIngestor } from "../lib/git-vault.js";
import { classifyHttpResponse, HostCircuitBreaker } from "../lib/waf-circuit.js";

/**
 * Generic static Nigerian question-bank harvester.
 *
 * Covers five public answer-key sites that are not behind a login or app-only
 * paywall: olevel.ng, vantelum.com, skolra.ng, dantopsacademy.com.ng and
 * cbt.varsity.ng. Every cursor represents one paper stream; cursor keys encode
 * the site/exam/subject/year so the adapter is fully resumable without a
 * separate metadata file, and every extracted question comes from public HTML
 * with its published answer. No answer is inferred or generated.
 */

const SOURCE = "ng-qbanks";
const CURSOR_PREFIX = "ngq:";

type Site = "olevel" | "vantelum" | "skolra" | "dantops" | "varsity";
const SITE_HOSTS: Record<Site, string> = {
  olevel: "olevel.ng",
  vantelum: "vantelum.com",
  skolra: "skolra.ng",
  dantops: "dantopsacademy.com.ng",
  varsity: "cbt.varsity.ng",
};

const SITE_ORDER: Record<Site, number> = {
  dantops: 0,
  olevel: 1,
  vantelum: 2,
  skolra: 3,
  varsity: 4,
};

const HTML_HEADERS = (ua: string) => ({
  "User-Agent": ua,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-GB,en;q=0.9",
  "Cache-Control": "no-cache",
});

interface StreamMeta {
  site: Site;
  examRaw: string;
  examBody: ExamBody;
  examVariant: string;
  subjectSlug: string;
  subjectCode: string;
  examYear: number;
  totalPages: number;
  key: string;
  url: string;
}

// Chrome-only UAs: dantopsacademy.com.ng returns HTTP 406 for some
// non-Chrome user agents. All five sites accept these desktop Chrome strings.
const CHROME_UA_POOL = USER_AGENT_POOL.filter((ua) => ua.includes("Chrome/"));

function firstUa(offset = 0): string {
  return CHROME_UA_POOL[offset % CHROME_UA_POOL.length] ?? USER_AGENT_POOL[0];
}

function siteHost(site: Site): string {
  return SITE_HOSTS[site];
}

export function getNgQbankHostFromCursorKey(cursorKey: string): string | null {
  if (!cursorKey.startsWith(CURSOR_PREFIX)) return null;
  const site = cursorKey.split(":")[1] as Site;
  return SITE_HOSTS[site] ?? null;
}

function makeOlevelKey(examRaw: string, slug: string, year: number, totalPages: number): string {
  return `${CURSOR_PREFIX}olevel:${examRaw}:${slug}:${year}:p${totalPages}`;
}

function makeSimpleKey(site: Exclude<Site, "olevel">, examRaw: string, slug: string, year: number): string {
  return `${CURSOR_PREFIX}${site}:${examRaw}:${slug}:${year}`;
}

function parseStreamKey(key: string): StreamMeta | null {
  if (!key.startsWith(CURSOR_PREFIX)) return null;
  const parts = key.split(":");
  if (parts.length < 5) return null;
  const site = parts[1] as Site;
  if (!SITE_HOSTS[site]) return null;
  const examRaw = parts[2].toLowerCase();
  const subjectSlug = parts[3].toLowerCase();
  const examYear = Number.parseInt(parts[4], 10);
  if (!/^(jamb|waec|neco|nabteb)(-gce)?$/.test(examRaw)) return null;
  // JAMB/WAEC archive papers go back to 1978-1979 (e.g. skolra english/1979);
  // keep the bound wide enough that seeded cursors never become unparseable
  // orphans that look runnable to the relay but are skipped by the harvester.
  if (!Number.isFinite(examYear) || examYear < 1970 || examYear > 2030) return null;
  const subjectCode = normalizeSubjectCode(subjectSlug);
  if (!subjectCode) return null;

  let totalPages = 1;
  if (site === "olevel") {
    const pm = (parts[5] ?? "").match(/^p(\d+)$/);
    if (!pm) return null;
    totalPages = Math.max(1, Math.min(64, Number.parseInt(pm[1], 10)));
  }

  let url: string;
  switch (site) {
    case "olevel":
      url = `https://olevel.ng/${examRaw}/${subjectSlug}/${examYear}`;
      break;
    case "vantelum":
      url = `https://vantelum.com/cbt/${examRaw}/${subjectSlug}/${examYear}/answers`;
      break;
    case "skolra":
      if (examRaw !== "jamb" && examRaw !== "waec") return null;
      url = `https://skolra.ng/${examRaw}-past-questions/${subjectSlug}/${examYear}`;
      break;
    case "dantops":
      if (examRaw !== "jamb" && examRaw !== "waec") return null;
      url = `https://dantopsacademy.com.ng/questions/${examRaw}/${subjectSlug}/${examYear}`;
      break;
    case "varsity":
      if (examRaw !== "jamb" && examRaw !== "waec" && examRaw !== "neco") return null;
      url = `https://cbt.varsity.ng/${examRaw}/${subjectSlug}/${examYear}`;
      break;
  }

  const { examBody } = normalizeExamBody(examRaw);
  const examVariant = /-gce$/.test(examRaw) ? "GCE" : "MAIN";
  return {
    site,
    examRaw,
    examBody,
    examVariant,
    subjectSlug,
    subjectCode,
    examYear,
    totalPages,
    key,
    url,
  };
}

function makeCursor(meta: Omit<StreamMeta, "key" | "url"> & { key: string; url: string }, nowIso: string): CrawlCursorEntry {
  return {
    cursorKey: meta.key,
    source: SOURCE,
    subjectCode: meta.subjectCode,
    examBody: meta.examBody,
    nextPage: 1,
    totalHarvested: 0,
    status: "active",
    consecutiveBlocks: 0,
    nextRetryAfter: null,
    zeroYieldPages: 0,
    updatedAt: nowIso,
  };
}

function extractLocs(xml: string): string[] {
  const out: string[] = [];
  for (const m of xml.matchAll(/<loc>([^<]+)<\/loc>/gi)) {
    const u = (m[1] ?? "").trim();
    if (u) out.push(u);
  }
  return out;
}

function pathParts(url: string): string[] {
  try {
    return new URL(url).pathname.split("/").filter(Boolean);
  } catch {
    return [];
  }
}

type FetchResult = {
  ok: boolean;
  status: number;
  text: string;
  kind: ReturnType<typeof classifyHttpResponse>;
  error?: string;
};

// Cloudflare in front of vantelum.com returns 403 to plain undici fetches
// from GitHub-hosted runner IPs. A real headless Chromium passes the browser
// check (and keeps the clearance cookie in one shared context). Requests are
// strictly serialised and paced (~1 request / 2.2s): firing four parallel
// browser navigations at Cloudflare tripped a 403 on the 4th request.
let vantelumBrowser: Browser | null = null;
let vantelumContext: BrowserContext | null = null;
let vantelumUseBrowserOnly = false;
let vantelumNextRequestAt = 0;
let vantelumConsecutiveFailures = 0;
let vantelumQueue: Promise<void> = Promise.resolve();

const VANTELUM_CHALLENGE_RE =
  /just a moment|checking your browser|cf-browser-verification|challenge-platform|attention required|verify you are human|enable javascript and cookies/i;

function isVantelumChallenge(html: string): boolean {
  return VANTELUM_CHALLENGE_RE.test(html.slice(0, 9000));
}

function hasVantelumContent(html: string, url: string): boolean {
  if (isVantelumChallenge(html)) return false;
  if (url.includes("/sitemap")) return /<urlset[\s>]/i.test(html) && /<loc>/i.test(html);
  return /class="q-item/.test(html);
}

async function ensureVantelumContext(): Promise<BrowserContext> {
  if (!vantelumBrowser || !vantelumBrowser.isConnected() || !vantelumContext) {
    vantelumBrowser = await chromium.launch({
      headless: true,
      args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
    });
    vantelumContext = await vantelumBrowser.newContext({
      userAgent: firstUa(0),
      locale: "en-GB",
      viewport: { width: 1366, height: 768 },
    });
    await vantelumContext.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => false });
    });
  }
  return vantelumContext;
}

async function fetchVantelumViaBrowser(url: string, breaker: HostCircuitBreaker, timeoutMs: number): Promise<FetchResult> {
  let resolveSlot!: () => void;
  const prev = vantelumQueue;
  vantelumQueue = new Promise<void>((resolve) => {
    resolveSlot = resolve;
  });
  await prev;
  try {
    const waitMs = Math.max(0, vantelumNextRequestAt - Date.now());
    if (waitMs > 0) await sleep(waitMs);
    vantelumNextRequestAt = Date.now() + 2_200;

    let lastStatus = 0;
    let lastHtml = "";
    let lastError = "";

    for (let attempt = 1; attempt <= 3; attempt++) {
      let page: Awaited<ReturnType<BrowserContext["newPage"]>> | null = null;
      try {
        const ctx = await ensureVantelumContext();
        page = await ctx.newPage();
        const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs + 10_000 });
        lastStatus = resp?.status() ?? 0;
        if (lastStatus === 404 || lastStatus === 410) {
          return { ok: false, status: lastStatus, text: "", kind: "not_found" };
        }
        // Give a managed challenge time to solve itself and reload the page.
        let html = await page.content();
        for (let w = 0; w < 4 && !hasVantelumContent(html, url); w++) {
          await page.waitForTimeout(w === 0 ? 1_800 : 3_000);
          html = await page.content();
        }
        lastHtml = html;
        if (hasVantelumContent(html, url)) {
          vantelumUseBrowserOnly = true;
          vantelumConsecutiveFailures = 0;
          breaker.recordOutcome(url, "ok", 200);
          return { ok: true, status: 200, text: html, kind: "ok" };
        }
        lastError = `challenge/HTTP ${lastStatus}`;
      } catch (err) {
        lastStatus = 0;
        lastError = String((err as Error)?.message ?? err).slice(0, 140);
      } finally {
        if (page) await page.close().catch(() => undefined);
      }
      if (attempt < 3) {
        // Back off before retrying; recreate the context if a challenge seems stuck.
        if (attempt === 2 && (lastStatus === 403 || /challenge|HTTP 0/i.test(lastError))) {
          try {
            await vantelumContext?.close();
          } catch {
            // ignore
          }
          vantelumContext = null;
        }
        await sleep(4_000 * attempt);
      }
    }

    vantelumConsecutiveFailures++;
    // Trip the host circuit only after repeated failures; a single Cloudflare
    // hiccup must not block all 500 vantelum cursors for a whole run.
    const trip = vantelumConsecutiveFailures >= 3;
    if (trip) breaker.recordOutcome(url, "waf_block", lastStatus, `browser_${lastStatus}`);
    return {
      ok: false,
      status: lastStatus,
      text: lastHtml,
      kind: trip ? "waf_block" : "transient_error",
      error: `browser ${lastError || `HTTP ${lastStatus}`} (fail ${vantelumConsecutiveFailures})`,
    };
  } finally {
    resolveSlot();
  }
}

export async function closeNgQbanksBrowser(): Promise<void> {
  try {
    await vantelumQueue;
  } catch {
    // ignore
  }
  try {
    await vantelumContext?.close();
  } catch {
    // ignore
  }
  try {
    await vantelumBrowser?.close();
  } catch {
    // ignore
  }
  vantelumContext = null;
  vantelumBrowser = null;
}

async function fetchPage(
  url: string,
  breaker: HostCircuitBreaker,
  uaIndex: number,
  timeoutMs = 20_000
): Promise<FetchResult> {
  let hostname = "";
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    // ignore
  }

  if (hostname === "vantelum.com" && vantelumUseBrowserOnly) {
    return await fetchVantelumViaBrowser(url, breaker, timeoutMs);
  }

  try {
    const res = await fetch(url, {
      headers: HTML_HEADERS(firstUa(uaIndex)),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "follow",
    });
    const text = await res.text();
    let kind: ReturnType<typeof classifyHttpResponse> = classifyHttpResponse(res.status, text.slice(0, 4096));
    // A plain fetch without browser Accept headers gets 406 from dantops; treat
    // any 406 as a host-level block rather than a per-paper failure.
    if (res.status === 406) kind = "waf_block";
    if (hostname === "vantelum.com" && (kind === "waf_block" || kind === "rate_limited")) {
      return await fetchVantelumViaBrowser(url, breaker, timeoutMs);
    }
    if (kind === "ok") {
      breaker.recordOutcome(url, "ok", res.status);
    } else if (kind === "waf_block" || kind === "rate_limited") {
      breaker.recordOutcome(url, kind, res.status, `http_${res.status}`);
    }
    return { ok: res.ok, status: res.status, text, kind };
  } catch (err) {
    if (hostname === "vantelum.com") {
      return await fetchVantelumViaBrowser(url, breaker, timeoutMs);
    }
    return {
      ok: false,
      status: 0,
      text: "",
      kind: "transient_error",
      error: String((err as Error)?.message ?? err).slice(0, 180),
    };
  }
}

async function discoverForSite(
  site: Site,
  breaker: HostCircuitBreaker,
  uaIndex: number
): Promise<CrawlCursorEntry[]> {
  const nowIso = new Date().toISOString();
  const entries: CrawlCursorEntry[] = [];
  const seen = new Set<string>();
  const push = (
    key: string,
    examRaw: string,
    subjectSlug: string,
    subjectCode: string,
    examYear: number,
    examBody: ExamBody,
    examVariant: string,
    totalPages = 1
  ) => {
    if (seen.has(key)) return;
    seen.add(key);
    entries.push(
      makeCursor(
        {
          site,
          examRaw,
          examBody,
          examVariant,
          subjectSlug,
          subjectCode,
          examYear,
          totalPages,
          key,
          url: "",
        },
        nowIso
      )
    );
  };

  if (site === "olevel") {
    const res = await fetchPage("https://olevel.ng/sitemap.xml", breaker, uaIndex);
    if (!res.ok) throw new Error(`olevel sitemap HTTP ${res.status}`);
    const roots = new Set<string>();
    const maxPageByRoot = new Map<string, number>();
    for (const loc of extractLocs(res.text)) {
      const p = pathParts(loc);
      if (p.length === 3 && /^\d{4}$/.test(p[2]) && /^(jamb|waec|neco|nabteb)(-gce)?$/.test(p[0])) {
        roots.add(loc.replace(/\/$/, ""));
      } else if (p.length === 4 && /^\d{4}$/.test(p[2]) && /^\d+$/.test(p[3])) {
        const root = `https://olevel.ng/${p[0]}/${p[1]}/${p[2]}`;
        const pg = Number.parseInt(p[3], 10);
        if (pg > 0) {
          const prev = maxPageByRoot.get(root) ?? 1;
          if (pg > prev) maxPageByRoot.set(root, Math.min(64, pg));
        }
      }
    }
    for (const root of Array.from(roots).sort()) {
      const p = pathParts(root);
      const [examRaw, slug, yearStr] = p;
      const subjectCode = normalizeSubjectCode(slug);
      if (!subjectCode) continue;
      const year = Number.parseInt(yearStr, 10);
      const totalPages = maxPageByRoot.get(root) ?? 1;
      const { examBody } = normalizeExamBody(examRaw);
      const examVariant = /-gce$/.test(examRaw) ? "GCE" : "MAIN";
      push(makeOlevelKey(examRaw, slug, year, totalPages), examRaw, slug, subjectCode, year, examBody, examVariant, totalPages);
    }
    return entries;
  }

  if (site === "vantelum") {
    const res = await fetchPage("https://vantelum.com/sitemap.xml", breaker, uaIndex);
    if (!res.ok) throw new Error(`vantelum sitemap HTTP ${res.status}`);
    for (const loc of extractLocs(res.text)) {
      const p = pathParts(loc);
      if (p.length !== 5 || p[0] !== "cbt" || p[4] !== "answers") continue;
      const examRaw = p[1].toLowerCase();
      if (examRaw !== "jamb" && examRaw !== "waec") continue;
      const slug = p[2].toLowerCase();
      if (!/^\d{4}$/.test(p[3])) continue;
      const year = Number.parseInt(p[3], 10);
      const subjectCode = normalizeSubjectCode(slug);
      if (!subjectCode) continue;
      const { examBody } = normalizeExamBody(examRaw);
      push(makeSimpleKey(site, examRaw, slug, year), examRaw, slug, subjectCode, year, examBody, "MAIN");
    }
    return entries;
  }

  if (site === "skolra") {
    const res = await fetchPage("https://skolra.ng/sitemap-past-questions.xml", breaker, uaIndex);
    if (!res.ok) throw new Error(`skolra sitemap HTTP ${res.status}`);
    for (const loc of extractLocs(res.text)) {
      const p = pathParts(loc);
      if (p.length !== 3 || !/^\d{4}$/.test(p[2])) continue;
      const m = p[0].match(/^(jamb|waec)-past-questions$/);
      if (!m) continue;
      const examRaw = m[1];
      const slug = p[1].toLowerCase();
      const subjectCode = normalizeSubjectCode(slug);
      if (!subjectCode) continue;
      const year = Number.parseInt(p[2], 10);
      const { examBody } = normalizeExamBody(examRaw);
      push(makeSimpleKey(site, examRaw, slug, year), examRaw, slug, subjectCode, year, examBody, "MAIN");
    }
    return entries;
  }

  if (site === "dantops") {
    const sitemaps = [
      "https://dantopsacademy.com.ng/sitemap-questions-jamb.xml",
      "https://dantopsacademy.com.ng/sitemap-questions-waec.xml",
    ];
    let okCount = 0;
    for (const sm of sitemaps) {
      const res = await fetchPage(sm, breaker, uaIndex);
      if (!res.ok) {
        console.warn(`[NgQbanks] dantops sitemap ${sm} HTTP ${res.status}`);
        continue;
      }
      okCount++;
      for (const loc of extractLocs(res.text)) {
        const p = pathParts(loc);
        if (p.length !== 4 || p[0] !== "questions" || !/^\d{4}$/.test(p[3])) continue;
        const examRaw = p[1].toLowerCase();
        if (examRaw !== "jamb" && examRaw !== "waec") continue;
        const slug = p[2].toLowerCase();
        const subjectCode = normalizeSubjectCode(slug);
        if (!subjectCode) continue;
        const year = Number.parseInt(p[3], 10);
        const { examBody } = normalizeExamBody(examRaw);
        push(makeSimpleKey(site, examRaw, slug, year), examRaw, slug, subjectCode, year, examBody, "MAIN");
      }
    }
    if (okCount === 0) throw new Error("dantops sitemaps unavailable");
    return entries;
  }

  // varsity
  const res = await fetchPage("https://cbt.varsity.ng/sitemaps/papers.xml", breaker, uaIndex);
  if (!res.ok) throw new Error(`varsity sitemap HTTP ${res.status}`);
  for (const loc of extractLocs(res.text)) {
    const p = pathParts(loc);
    if (p.length !== 3 || !/^\d{4}$/.test(p[2])) continue;
    const examRaw = p[0].toLowerCase();
    if (examRaw !== "jamb" && examRaw !== "waec" && examRaw !== "neco") continue;
    const slug = p[1].toLowerCase();
    const subjectCode = normalizeSubjectCode(slug);
    if (!subjectCode) continue;
    const year = Number.parseInt(p[2], 10);
    const { examBody } = normalizeExamBody(examRaw);
    push(makeSimpleKey(site, examRaw, slug, year), examRaw, slug, subjectCode, year, examBody, "MAIN");
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Extraction helpers
// ---------------------------------------------------------------------------

function replaceKatexWithTex($: cheerio.CheerioAPI): void {
  $(".katex").each((_, el) => {
    const $el = $(el);
    const tex = $el.find('annotation[encoding="application/x-tex"]').first().text().trim();
    if (tex) $el.replaceWith(`$${tex}$`);
  });
}

function cleanText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Removes site-authoring artefacts that some Nigerian question banks embed in
 * their explanations/stems:
 *  - a duplicated "Answer: A." / "Correct answer: C" line (the real key is
 *    already stored in answerKey),
 *  - literal "rn" line-break remnants from Word exports ("death. rnThe ..."),
 *  - skolra's "From the novel; ****" placeholder header.
 */
function cleanNgqText(value: string): string {
  let t = value;
  if (/^\s*(?:Answer|Correct\s+answer)\s*:/i.test(t)) {
    t = t.replace(/^\s*(?:Answer|Correct\s+answer)\s*:\s*[A-E](?:\b|[\.\)])[\.\)\-:]?\s*/i, "");
  }
  t = t.replace(/\s+rn(?=[A-Z])/g, " ");
  return t.trim();
}

function cleanSkolraStem(value: string): string {
  let t = value;
  if (/^\s*From the novel;\s*\*+\s*/i.test(t)) {
    t = t.replace(/^\s*From the novel;\s*\*+\s*/i, "");
    t = t.replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n");
  }
  return t.trim();
}

function isPlaceholderStem(stem: string): boolean {
  return /^\s*\*-\s*\d+\s*-\*\s*$/.test(stem);
}

function cleanHtml($: cheerio.CheerioAPI, el: cheerio.Cheerio<any>): string {
  if (!el.length) return "";
  return cleanHtmlFragmentToMd(el.html() ?? el.text() ?? "");
}

function addImagesFromRoot(
  $: cheerio.CheerioAPI,
  $root: cheerio.Cheerio<any>,
  pageUrl: string,
  out: string[],
  max = 6
): void {
  $root.find("img").each((_, el) => {
    if (out.length >= max) return;
    const $img = $(el);
    const raw = ($img.attr("src") || $img.attr("data-src") || $img.attr("data-lazy-src") || "").trim();
    if (!raw || /^data:/i.test(raw)) return;
    if (/logo|favicon|avatar|icon|sprite|brand|badge|placeholder|pixel|tracking|advert|\/ads?\//i.test(raw)) return;
    try {
      const abs = new URL(raw, pageUrl).toString();
      if (!out.includes(abs)) out.push(abs);
    } catch {
      // ignore malformed image URL
    }
  });
}

function parseOptionLetter(raw: string): string {
  const m = cleanText(raw).match(/([A-Ea-e])/);
  return m ? m[1].toUpperCase() : "";
}

function extractPassageNearArticle($: cheerio.CheerioAPI, $article: cheerio.Cheerio<any>): string | null {
  const $aside = $article.prevAll("aside.passage").first();
  if (!$aside.length) return null;
  const $body = $aside.find(".pbody").first();
  const md = cleanHtmlFragmentToMd($body.length ? $body.html() ?? "" : $aside.html() ?? "");
  return md.length >= 40 ? md : null;
}

// ---------------------------------------------------------------------------
// Olevel.ng
// ---------------------------------------------------------------------------

export function extractOlevelQuestionsFromHtml(html: string, pageUrl: string): RawHarvestedQuestion[] {
  const p = pathParts(pageUrl);
  let examRaw = "";
  let subjectSlug = "";
  let yearStr = "";
  if (p.length === 3 && /^\d{4}$/.test(p[2])) {
    examRaw = p[0].toLowerCase();
    subjectSlug = p[1].toLowerCase();
    yearStr = p[2];
  } else if (p.length === 4 && /^\d{4}$/.test(p[2]) && /^\d+$/.test(p[3])) {
    examRaw = p[0].toLowerCase();
    subjectSlug = p[1].toLowerCase();
    yearStr = p[2];
  } else {
    return [];
  }
  if (!/^(jamb|waec|neco|nabteb)(-gce)?$/.test(examRaw)) return [];
  const examYear = Number.parseInt(yearStr, 10);
  const subjectCode = normalizeSubjectCode(subjectSlug);
  if (!subjectCode) return [];
  const { examBody } = normalizeExamBody(examRaw);
  const examVariant = /-gce$/.test(examRaw) ? "GCE" : "MAIN";

  const $ = cheerio.load(html);
  replaceKatexWithTex($);
  const results: RawHarvestedQuestion[] = [];
  const seenNums = new Set<number>();

  $("article.q").each((idx, el) => {
    const $art = $(el);
    if (($art.attr("data-type") ?? "").toLowerCase() !== "objective") return;
    // Olevel renders KaTeX without a TeX annotation, so any remaining
    // `.katex` would be flattened into ambiguous glyph soup. Skip those
    // questions rather than store a mangled stem or option.
    if ($art.find(".katex").length > 0) return;
    const $ol = $art.find("ol.opts").first();
    if (!$ol.length) return;

    const rawNum = cleanText($art.attr("data-n") ?? ($art.find(".qn").first().text() || $art.attr("id") || ""));
    const numMatch = rawNum.match(/(\d+)/);
    const questionNumber = numMatch ? Number.parseInt(numMatch[1], 10) : idx + 1;
    if (!Number.isFinite(questionNumber) || questionNumber <= 0 || seenNums.has(questionNumber)) return;

    const stemMd = cleanHtml($, $art.find(".qt").first());
    if (stemMd.length < 5) return;

    const imageUrls: string[] = [];
    addImagesFromRoot($, $art, pageUrl, imageUrls);

    const options: Array<{ key: string; textMd: string }> = [];
    const seenKeys = new Set<string>();
    $ol.children("li").each((_, li) => {
      const $li = $(li);
      const key = parseOptionLetter($li.find(".ol").first().text());
      if (!key || seenKeys.has(key)) return;
      const textMd = cleanHtml($, $li.find(".ot").first());
      if (!textMd) return;
      seenKeys.add(key);
      options.push({ key, textMd });
    });
    if (options.length < 2) return;

    const ansLetter = parseOptionLetter($art.find(".ansbox .ans .ol").first().text());
    const dataAnswerRaw = ($ol.attr("data-answer") ?? "").trim();
    const dataAnswerIdx = /^\d+$/.test(dataAnswerRaw) ? Number.parseInt(dataAnswerRaw, 10) : NaN;
    const dataAnswerLetter =
      Number.isInteger(dataAnswerIdx) && dataAnswerIdx >= 0 && dataAnswerIdx < options.length
        ? options[dataAnswerIdx].key
        : "";
    // Both the option highlight index and answer box are public. Require them
    // to agree when both are present; otherwise skip rather than risk a bad key.
    if (ansLetter && dataAnswerLetter && ansLetter !== dataAnswerLetter) return;
    const answerKey = ansLetter || dataAnswerLetter;
    if (!answerKey || !options.some((o) => o.key === answerKey)) return;

    const passageText = extractPassageNearArticle($, $art);
    const qId = $art.attr("id") || `q${questionNumber}`;
    seenNums.add(questionNumber);
    results.push({
      sourceId: `ngq:olevel:${examRaw}:${subjectSlug}:${examYear}:q${questionNumber}`,
      sourceUrl: `${pageUrl}#${qId}`,
      examBody,
      examVariant,
      examYear,
      questionNumber,
      subjectCode,
      paperType: "OBJ",
      passageText,
      stemMd,
      options,
      answerKey,
      explanationMd: null,
      imageUrls,
    });
  });

  return results;
}

// ---------------------------------------------------------------------------
// Vantelum.com
// ---------------------------------------------------------------------------

export function extractVantelumQuestionsFromHtml(html: string, pageUrl: string): RawHarvestedQuestion[] {
  const p = pathParts(pageUrl);
  if (p.length !== 5 || p[0] !== "cbt" || p[4] !== "answers") return [];
  const examRaw = p[1].toLowerCase();
  if (examRaw !== "jamb" && examRaw !== "waec") return [];
  const subjectSlug = p[2].toLowerCase();
  const subjectCode = normalizeSubjectCode(subjectSlug);
  if (!subjectCode || !/^\d{4}$/.test(p[3])) return [];
  const examYear = Number.parseInt(p[3], 10);
  const { examBody } = normalizeExamBody(examRaw);

  const $ = cheerio.load(html);
  replaceKatexWithTex($);
  const results: RawHarvestedQuestion[] = [];
  const seenNums = new Set<number>();

  $(".q-item").each((idx, el) => {
    const $q = $(el);
    const numText = cleanText($q.find(".q-num").first().text() || $q.attr("id") || "");
    const numMatch = numText.match(/(\d+)/);
    const questionNumber = numMatch ? Number.parseInt(numMatch[1], 10) : idx + 1;
    if (questionNumber <= 0 || seenNums.has(questionNumber)) return;

    const stemMd = cleanHtml($, $q.find(".q-text").first());
    if (stemMd.length < 5) return;

    const imageUrls: string[] = [];
    addImagesFromRoot($, $q, pageUrl, imageUrls);

    const options: Array<{ key: string; textMd: string }> = [];
    const correctKeys: string[] = [];
    $q.find(".opt-row").each((_, optEl) => {
      const $opt = $(optEl);
      const key = parseOptionLetter($opt.find(".opt-key").first().text());
      if (!key || options.some((o) => o.key === key)) return;
      const $clone = $opt.clone();
      $clone.find(".opt-key, .correct-tick, svg").remove();
      const textMd = cleanHtmlFragmentToMd($clone.html() ?? "");
      if (!textMd) return;
      options.push({ key, textMd });
      const cls = $opt.attr("class") ?? "";
      if (/(^|\s)correct(\s|$)/.test(cls)) correctKeys.push(key);
    });
    if (options.length < 2 || correctKeys.length !== 1) return;
    const answerKey = correctKeys[0];
    if (!options.some((o) => o.key === answerKey)) return;

    const explanationParts: string[] = [];
    $q.find(".explanation .expl-text").each((_, expEl) => {
      const t = cleanNgqText(cleanHtml($, $(expEl)));
      if (t) explanationParts.push(t);
    });
    const explanationMd = explanationParts.length ? explanationParts.join("\n\n") : null;

    const qId = $q.attr("id") || `q${questionNumber}`;
    seenNums.add(questionNumber);
    results.push({
      sourceId: `ngq:vantelum:${examRaw}:${subjectSlug}:${examYear}:q${questionNumber}`,
      sourceUrl: `${pageUrl}#${qId}`,
      examBody,
      examYear,
      questionNumber,
      subjectCode,
      paperType: "OBJ",
      stemMd,
      options,
      answerKey,
      explanationMd,
      imageUrls,
    });
  });

  return results;
}

// ---------------------------------------------------------------------------
// Skolra.ng
// ---------------------------------------------------------------------------

export function extractSkolraQuestionsFromHtml(html: string, pageUrl: string): RawHarvestedQuestion[] {
  const p = pathParts(pageUrl);
  if (p.length !== 3 || !/^\d{4}$/.test(p[2])) return [];
  const examMatch = p[0].match(/^(jamb|waec)-past-questions$/);
  if (!examMatch) return [];
  const examRaw = examMatch[1];
  const subjectSlug = p[1].toLowerCase();
  const subjectCode = normalizeSubjectCode(subjectSlug);
  if (!subjectCode) return [];
  const examYear = Number.parseInt(p[2], 10);
  const { examBody } = normalizeExamBody(examRaw);

  const $ = cheerio.load(html);
  replaceKatexWithTex($);
  const results: RawHarvestedQuestion[] = [];
  const seenNums = new Set<number>();

  $("li.q").each((idx, el) => {
    const $q = $(el);
    const numText = cleanText($q.find(".q-n").first().text() || $q.attr("id") || "");
    const numMatch = numText.match(/(\d+)/);
    const questionNumber = numMatch ? Number.parseInt(numMatch[1], 10) : idx + 1;
    if (questionNumber <= 0 || seenNums.has(questionNumber)) return;

    const $stem = $q.find(".q-stem").first().clone();
    $stem.find(".q-n").remove();
    const stemMd = cleanSkolraStem(cleanNgqText(cleanHtmlFragmentToMd($stem.html() ?? "")));
    if (stemMd.length < 5) return;

    const imageUrls: string[] = [];
    addImagesFromRoot($, $q, pageUrl, imageUrls);

    const options: Array<{ key: string; textMd: string }> = [];
    const rightKeys: string[] = [];
    $q.find("ol.q-opts > li.q-opt").each((_, optEl) => {
      const $opt = $(optEl);
      const key = parseOptionLetter($opt.find(".q-l").first().text());
      if (!key || options.some((o) => o.key === key)) return;
      const textMd = cleanHtml($, $opt.find(".q-t").first());
      if (!textMd) return;
      options.push({ key, textMd });
      const cls = $opt.attr("class") ?? "";
      if (/(^|\s)q-right(\s|$)/.test(cls)) rightKeys.push(key);
    });
    if (options.length < 2 || rightKeys.length !== 1) return;

    const ansKeyText = cleanText($q.find("details.q-ans .q-key").first().text());
    const keyFromAnswer = parseOptionLetter(
      $q.find("details.q-ans .q-key b").first().text() || ansKeyText.replace(/^[^:]*:\s*/, "")
    );
    const rightKey = rightKeys[0];
    if (keyFromAnswer && keyFromAnswer !== rightKey) return;
    const answerKey = keyFromAnswer || rightKey;
    if (!answerKey || !options.some((o) => o.key === answerKey)) return;

    const whyParts: string[] = [];
    $q.find("details.q-ans .q-why").each((_, whyEl) => {
      const t = cleanHtml($, $(whyEl));
      if (t) whyParts.push(t);
    });
    const explanationMd = whyParts.length ? whyParts.join("\n\n") : null;

    const qId = $q.attr("id") || `q${questionNumber}`;
    seenNums.add(questionNumber);
    results.push({
      sourceId: `ngq:skolra:${examRaw}:${subjectSlug}:${examYear}:q${questionNumber}`,
      sourceUrl: `${pageUrl}#${qId}`,
      examBody,
      examYear,
      questionNumber,
      subjectCode,
      paperType: "OBJ",
      stemMd,
      options,
      answerKey,
      explanationMd,
      imageUrls,
    });
  });

  return results;
}

// ---------------------------------------------------------------------------
// DanTops Academy
// ---------------------------------------------------------------------------

export function extractDantopsPaperQuestionLinks(html: string, paperUrl: string): string[] {
  const p = pathParts(paperUrl);
  if (p.length !== 4 || p[0] !== "questions") return [];
  const examRaw = p[1].toLowerCase();
  const subjectSlug = p[2].toLowerCase();
  const year = p[3];
  if (!/^\d{4}$/.test(year) || (examRaw !== "jamb" && examRaw !== "waec")) return [];
  const $ = cheerio.load(html);
  const byNum = new Map<number, string>();
  $("a[href]").each((_, a) => {
    const href = ($(a).attr("href") ?? "").trim();
    if (!href) return;
    let u: URL;
    try {
      u = new URL(href, paperUrl);
    } catch {
      return;
    }
    const qp = u.pathname.split("/").filter(Boolean);
    if (qp.length !== 5 || qp[0] !== "questions") return;
    if (qp[1].toLowerCase() !== examRaw || qp[2].toLowerCase() !== subjectSlug || qp[3] !== year) return;
    if (!/^\d+$/.test(qp[4])) return;
    const n = Number.parseInt(qp[4], 10);
    if (n <= 0 || byNum.has(n)) return;
    byNum.set(n, `${u.origin}${u.pathname}`);
  });
  return Array.from(byNum.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, u]) => u);
}

export function extractDantopsQuestionFromHtml(html: string, questionUrl: string): RawHarvestedQuestion | null {
  const p = pathParts(questionUrl);
  if (p.length !== 5 || p[0] !== "questions") return null;
  const examRaw = p[1].toLowerCase();
  const subjectSlug = p[2].toLowerCase();
  const yearStr = p[3];
  const qStr = p[4];
  if ((examRaw !== "jamb" && examRaw !== "waec") || !/^\d{4}$/.test(yearStr) || !/^\d+$/.test(qStr)) return null;
  const subjectCode = normalizeSubjectCode(subjectSlug);
  if (!subjectCode) return null;
  const examYear = Number.parseInt(yearStr, 10);
  const questionNumber = Number.parseInt(qStr, 10);
  const { examBody } = normalizeExamBody(examRaw);

  const $ = cheerio.load(html);
  replaceKatexWithTex($);
  const $h1 = $("h1").first();
  const stemMd = cleanNgqText(cleanHtml($, $h1));
  if (stemMd.length < 5 || isPlaceholderStem(stemMd)) return null;

  const imageUrls: string[] = [];
  addImagesFromRoot($, $h1, questionUrl, imageUrls);
  addImagesFromRoot($, $(".dt-options").first(), questionUrl, imageUrls);
  addImagesFromRoot($, $(".dt-explanation").first(), questionUrl, imageUrls);

  const options: Array<{ key: string; textMd: string }> = [];
  const correctKeys: string[] = [];
  $(".dt-options .dt-option").each((_, optEl) => {
    const $opt = $(optEl);
    const key = parseOptionLetter($opt.find("strong").first().text());
    if (!key || options.some((o) => o.key === key)) return;
    const $clone = $opt.clone();
    $clone.find("strong, .dt-correct-tag").remove();
    const textMd = cleanHtmlFragmentToMd($clone.html() ?? "");
    if (!textMd) return;
    options.push({ key, textMd });
    const cls = $opt.attr("class") ?? "";
    if (/(^|\s)dt-option-correct(\s|$)/.test(cls)) correctKeys.push(key);
  });
  if (options.length < 2 || correctKeys.length !== 1) return null;
  const rightKey = correctKeys[0];
  const answerFromText = parseOptionLetter($(".dt-explanation .dt-answer strong").first().text());
  if (answerFromText && answerFromText !== rightKey) return null;
  const answerKey = answerFromText || rightKey;
  if (!answerKey || !options.some((o) => o.key === answerKey)) return null;

  const $exp = $(".dt-explanation").first().clone();
  $exp.find(".dt-answer, h2").remove();
  const explanationMd = cleanNgqText(cleanHtmlFragmentToMd($exp.html() ?? "")) || null;

  return {
    sourceId: `ngq:dantops:${examRaw}:${subjectSlug}:${examYear}:q${questionNumber}`,
    sourceUrl: questionUrl,
    examBody,
    examYear,
    questionNumber,
    subjectCode,
    paperType: "OBJ",
    stemMd,
    options,
    answerKey,
    explanationMd,
    imageUrls,
  };
}

// ---------------------------------------------------------------------------
// Varsity CBT
// ---------------------------------------------------------------------------

export function extractVarsityQuestionsFromHtml(html: string, pageUrl: string): RawHarvestedQuestion[] {
  const p = pathParts(pageUrl);
  if (p.length !== 3 || !/^\d{4}$/.test(p[2])) return [];
  const examRaw = p[0].toLowerCase();
  if (examRaw !== "jamb" && examRaw !== "waec" && examRaw !== "neco") return [];
  const subjectSlug = p[1].toLowerCase();
  const subjectCode = normalizeSubjectCode(subjectSlug);
  if (!subjectCode) return [];
  const examYear = Number.parseInt(p[2], 10);
  const { examBody } = normalizeExamBody(examRaw);

  const $ = cheerio.load(html);
  replaceKatexWithTex($);
  const results: RawHarvestedQuestion[] = [];
  const seenNums = new Set<number>();

  $("article.q-card").each((idx, el) => {
    const $card = $(el);
    const numLabel = cleanText($card.find(".q-num").first().text());
    const numMatch = numLabel.match(/(\d+)/);
    const questionNumber = numMatch ? Number.parseInt(numMatch[1], 10) : idx + 1;
    if (questionNumber <= 0 || seenNums.has(questionNumber)) return;

    const stemMd = cleanHtml($, $card.find(".q-text").first());
    if (stemMd.length < 5) return;

    const imageUrls: string[] = [];
    addImagesFromRoot($, $card, pageUrl, imageUrls);

    const options: Array<{ key: string; textMd: string }> = [];
    $card.find(".opt").each((_, optEl) => {
      const $opt = $(optEl);
      const key = parseOptionLetter($opt.find(".opt-key").first().text());
      if (!key || options.some((o) => o.key === key)) return;
      const textMd = cleanHtml($, $opt.find(".opt-text").first());
      if (!textMd) return;
      options.push({ key, textMd });
    });
    if (options.length < 2) return;

    const ansBody = $card.find("details.ans .ans-body").first();
    if (!ansBody.length) return;
    const ansText = cleanText(ansBody.text());
    const ansMatch = ansText.match(/Answer:\s*([A-Ea-e])\b/);
    const answerKey = ansMatch ? ansMatch[1].toUpperCase() : "";
    if (!answerKey || !options.some((o) => o.key === answerKey)) return;

    const bodyHtml = ansBody.html() ?? "";
    const marker = bodyHtml.search(/<strong>[^<]*Explanation[^<]*<\/strong>/i);
    let explanationMd: string | null = null;
    if (marker >= 0) {
      const after = bodyHtml.slice(marker).replace(/<strong>[^<]*Explanation[^<]*<\/strong>/i, "");
      const t = cleanNgqText(cleanHtmlFragmentToMd(after));
      if (t) explanationMd = t;
    } else {
      const t = cleanNgqText(cleanHtml($, ansBody));
      if (t) explanationMd = t;
    }

    const cardHref = $card.find(".q-num a").first().attr("href");
    let sourceUrl = `${pageUrl}#q${questionNumber}`;
    if (cardHref) {
      try {
        sourceUrl = new URL(cardHref, pageUrl).toString();
      } catch {
        // keep fallback
      }
    }
    seenNums.add(questionNumber);
    results.push({
      sourceId: `ngq:varsity:${examRaw}:${subjectSlug}:${examYear}:q${questionNumber}`,
      sourceUrl,
      examBody,
      examYear,
      questionNumber,
      subjectCode,
      paperType: "OBJ",
      stemMd,
      options,
      answerKey,
      explanationMd,
      imageUrls,
    });
  });

  return results;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

function markCursorBlocked(cursor: CrawlCursorEntry, reason: string, waf: boolean): void {
  const strikes = (cursor.consecutiveBlocks ?? 0) + 1;
  // Transient failures (timeouts, 5xx) get a short per-cursor backoff but never
  // trip the host circuit or an ASN quarantine; only WAF/rate-limit blocks do.
  if (!waf) {
    const waitMinutes = Math.min(120, 10 * strikes);
    cursor.status = "active";
    cursor.consecutiveBlocks = strikes;
    cursor.nextRetryAfter = new Date(Date.now() + waitMinutes * 60_000).toISOString();
    cursor.lastError = reason.slice(0, 240);
    cursor.updatedAt = new Date().toISOString();
    return;
  }
  let status: CrawlCursorEntry["status"] = "blocked";
  let waitMinutes = 30;
  if (strikes === 1) waitMinutes = 30;
  else if (strikes === 2) waitMinutes = 120;
  else if (strikes >= 3 && cursor.totalHarvested === 0 && isUnproxiedAzureRunner()) {
    status = "asn_quarantined";
    waitMinutes = 24 * 60;
  } else waitMinutes = 480;
  cursor.status = status;
  cursor.consecutiveBlocks = strikes;
  cursor.nextRetryAfter = new Date(Date.now() + waitMinutes * 60_000).toISOString();
  cursor.lastError = reason.slice(0, 240);
  cursor.updatedAt = new Date().toISOString();
}

function markCursorSuccess(cursor: CrawlCursorEntry, nextPage: number, completed: boolean, added: number): void {
  const nowIso = new Date().toISOString();
  cursor.nextPage = nextPage;
  cursor.totalHarvested = (cursor.totalHarvested ?? 0) + added;
  cursor.status = completed ? "completed" : "active";
  cursor.consecutiveBlocks = 0;
  cursor.nextRetryAfter = null;
  cursor.zeroYieldPages = added > 0 ? 0 : (cursor.zeroYieldPages ?? 0) + 1;
  cursor.lastError = undefined;
  cursor.updatedAt = nowIso;
}

function cursorSortPriority(c: CrawlCursorEntry): [number, number, number, number, string] {
  const meta = parseStreamKey(c.cursorKey);
  if (!meta) return [0, 0, 0, 0, c.cursorKey];
  // Newest papers first, then site priority, then exam body, then key.
  return [-meta.examYear, SITE_ORDER[meta.site], 0, c.nextPage ?? 1, c.cursorKey];
}

interface StreamOutcome {
  items: RawHarvestedQuestion[];
  nextPage: number;
  completed: boolean;
  blocked?: { reason: string; host: string; waf?: boolean };
  fetches: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function harvestNgQbanks(
  ingestor: VaultIngestor,
  options: {
    maxFetchesThisRun?: number;
    concurrency?: number;
    deadlineEpochMs: number;
  }
) {
  const maxFetches = Math.max(1, options.maxFetchesThisRun ?? 360);
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const breaker = new HostCircuitBreaker();
  await breaker.load();

  const cursorList = await loadCursors();
  const cursorMap = new Map<string, CrawlCursorEntry>();
  for (const c of cursorList) cursorMap.set(c.cursorKey, c);

  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let savedSeedCount = 0;

  // Discover/refresh sitemaps each run and merge in any stream keys that are
  // not registered yet. A failed sitemap on one site never blocks the others,
  // and newly published papers get picked up without manual reseeding.
  const allSites: Site[] = ["olevel", "vantelum", "skolra", "dantops", "varsity"];
  for (const site of allSites) {
    const baseUrl = `https://${siteHost(site)}/`;
    if (breaker.isOpen(baseUrl)) continue;
    try {
      const entries = await discoverForSite(site, breaker, 0);
      let added = 0;
      for (const entry of entries) {
        if (!cursorMap.has(entry.cursorKey)) {
          cursorMap.set(entry.cursorKey, entry);
          added++;
        }
      }
      savedSeedCount += added;
      if (added > 0) {
        console.log(`[NgQbanks] Seeded ${added} new ${site} stream(s) (${entries.length} in sitemap).`);
      } else if (entries.length === 0) {
        console.warn(`[NgQbanks] ${site} sitemap yielded 0 valid streams.`);
      }
    } catch (err) {
      console.warn(`[NgQbanks] ${site} discovery failed:`, String((err as Error)?.message ?? err).slice(0, 180));
    }
  }
  await breaker.flush();

  if (savedSeedCount > 0) {
    await saveCursors(Array.from(cursorMap.values()));
  }

  const nowMs = Date.now();
  const hostBlocked = new Set<string>();
  const candidates = Array.from(cursorMap.values())
    .filter((c) => {
      if (c.source !== SOURCE) return false;
      if (c.status !== "active") return false;
      if (c.nextRetryAfter) {
        const t = Date.parse(c.nextRetryAfter);
        if (Number.isFinite(t) && t > nowMs) return false;
      }
      const meta = parseStreamKey(c.cursorKey);
      if (!meta) return false;
      const host = siteHost(meta.site);
      if (hostBlocked.has(host)) return false;
      if (breaker.isOpen(meta.url)) return false;
      return true;
    })
    .sort((a, b) => {
      const pa = cursorSortPriority(a);
      const pb = cursorSortPriority(b);
      for (let i = 0; i < pa.length; i++) {
        if (pa[i] < pb[i]) return -1;
        if (pa[i] > pb[i]) return 1;
      }
      return 0;
    });

  let budgetUsed = 0;
  let budgetExhausted = false;
  const tryReserveFetch = (): boolean => {
    if (budgetUsed >= maxFetches) {
      budgetExhausted = true;
      return false;
    }
    budgetUsed++;
    return true;
  };

  let ingestChain: Promise<unknown> = Promise.resolve();
  const ingestSerialized = (items: RawHarvestedQuestion[]) => {
    const run = ingestChain.then(() => ingestor.ingestBatch(items));
    ingestChain = run.catch(() => undefined);
    return run.then((s) => ({
      newCanonical: s.newCanonical,
      clonesLinked: s.clonesLinked,
      keyConflicts: s.keyConflicts,
    }));
  };

  let saveChain: Promise<void> = Promise.resolve();
  const persistCursors = () => {
    const snapshot = Array.from(cursorMap.values());
    saveChain = saveChain.then(() => saveCursors(snapshot));
    return saveChain;
  };

  let changedSinceSave = 0;
  const totalCandidates = candidates.length;
  let processedStreams = 0;

  const hostTransientFailures = new Map<string, number>();
  const hostNextSlot = new Map<string, number>();
  const acquireHostSlot = async (host: string): Promise<void> => {
    const now = Date.now();
    const slot = Math.max(now, hostNextSlot.get(host) ?? 0);
    hostNextSlot.set(host, slot + 300);
    if (slot > now) await sleep(slot - now);
  };

  const processStream = async (
    cursor: CrawlCursorEntry,
    meta: StreamMeta
  ): Promise<StreamOutcome> => {
    const host = siteHost(meta.site);
    let fetches = 0;
    const uaBase = Array.from(cursor.cursorKey).reduce((sum, ch) => sum + ch.charCodeAt(0), 0);

    const fetchTracked = async (url: string): Promise<{ result: FetchResult | null; budgetStop: boolean }> => {
      if (hostBlocked.has(host)) return { result: null, budgetStop: false };
      if (breaker.isOpen(url)) return { result: null, budgetStop: false };
      if (Date.now() >= options.deadlineEpochMs) return { result: null, budgetStop: true };
      if (!tryReserveFetch()) return { result: null, budgetStop: true };
      fetches++;
      // Space requests per host (~4 req/s) across all workers so a bursty
      // concurrency=4 never looks like a scraper stampede to shared hosting.
      await acquireHostSlot(host);
      if (Date.now() >= options.deadlineEpochMs) return { result: null, budgetStop: true };
      const result = await fetchPage(url, breaker, uaBase + fetches);
      if (result.ok) {
        hostTransientFailures.set(host, 0);
      } else if (result.kind === "waf_block" || result.kind === "rate_limited") {
        hostBlocked.add(host);
      } else if (result.kind === "transient_error" || result.kind === "not_found") {
        if (result.kind === "transient_error") {
          const fails = (hostTransientFailures.get(host) ?? 0) + 1;
          hostTransientFailures.set(host, fails);
          // Stop hammering a host that is timing out or returning 5xx.
          if (fails >= 6) hostBlocked.add(host);
        }
      }
      return { result, budgetStop: false };
    };

    // Olevel: each cursor walks all objective pages for one paper.
    if (meta.site === "olevel") {
      const items: RawHarvestedQuestion[] = [];
      let page = Math.max(1, cursor.nextPage ?? 1);
      let blocked: StreamOutcome["blocked"] = undefined;
      while (page <= meta.totalPages) {
        const pageUrl = page === 1 ? meta.url : `${meta.url}/${page}`;
        const { result, budgetStop } = await fetchTracked(pageUrl);
        if (!result) {
          if (budgetStop) break;
          break;
        }
        if (result.status === 404 || result.status === 410) {
          // A missing root page means the paper URL is invalid (e.g. a typo in
          // the sitemap); don't spend one fetch per phantom pagination page.
          if (page === 1) {
            return { items, nextPage: meta.totalPages + 1, completed: true, fetches };
          }
          page++;
          continue;
        }
        if (!result.ok) {
          const waf = result.kind === "waf_block" || result.kind === "rate_limited";
          if (waf) hostBlocked.add(host);
          blocked = { reason: result.error || `HTTP ${result.status}`, host, waf };
          break;
        }
        const extracted = extractOlevelQuestionsFromHtml(result.text, pageUrl);
        items.push(...extracted);
        page++;
      }
      return {
        items,
        nextPage: page,
        completed: !blocked && page > meta.totalPages,
        blocked,
        fetches,
      };
    }

    // Dantops: paper cursor walks individual question pages.
    if (meta.site === "dantops") {
      const paperFetch = await fetchTracked(meta.url);
      const paperRes = paperFetch.result;
      if (!paperRes) {
        return { items: [], nextPage: cursor.nextPage ?? 1, completed: false, fetches };
      }
      if (paperRes.status === 404 || paperRes.status === 410) {
        return { items: [], nextPage: 1, completed: true, fetches };
      }
      if (!paperRes.ok) {
        const waf = paperRes.kind === "waf_block" || paperRes.kind === "rate_limited";
        const blocked = {
          reason: paperRes.error || `paper HTTP ${paperRes.status}`,
          host,
          waf,
        };
        if (waf) hostBlocked.add(host);
        return { items: [], nextPage: cursor.nextPage ?? 1, completed: false, blocked, fetches };
      }
      const links = extractDantopsPaperQuestionLinks(paperRes.text, meta.url);
      if (links.length === 0) {
        return { items: [], nextPage: 1, completed: true, fetches };
      }
      const items: RawHarvestedQuestion[] = [];
      let idx = Math.max(1, cursor.nextPage ?? 1);
      let blocked: StreamOutcome["blocked"] = undefined;
      let budgetStop = false;
      while (idx <= links.length) {
        const qFetch = await fetchTracked(links[idx - 1]);
        const qRes = qFetch.result;
        if (!qRes) {
          if (qFetch.budgetStop) budgetStop = true;
          break;
        }
        if (qRes.status === 404 || qRes.status === 410) {
          idx++;
          continue;
        }
        if (!qRes.ok) {
          const waf = qRes.kind === "waf_block" || qRes.kind === "rate_limited";
          if (waf) hostBlocked.add(host);
          blocked = { reason: qRes.error || `question HTTP ${qRes.status}`, host, waf };
          break;
        }
        const q = extractDantopsQuestionFromHtml(qRes.text, links[idx - 1]);
        if (q) items.push(q);
        idx++;
      }
      const completed = !blocked && !budgetStop && idx > links.length;
      return { items, nextPage: idx, completed, blocked, fetches };
    }

    // Single-page streams: vantelum | skolra | varsity.
    if ((cursor.nextPage ?? 1) > 1) {
      return { items: [], nextPage: 2, completed: true, fetches };
    }
    const { result } = await fetchTracked(meta.url);
    if (!result) {
      return { items: [], nextPage: 1, completed: false, fetches };
    }
    if (result.status === 404 || result.status === 410) {
      return { items: [], nextPage: 2, completed: true, fetches };
    }
    if (!result.ok) {
      const waf = result.kind === "waf_block" || result.kind === "rate_limited";
      const blocked = { reason: result.error || `HTTP ${result.status}`, host, waf };
      if (waf) hostBlocked.add(host);
      return { items: [], nextPage: 1, completed: false, blocked, fetches };
    }
    let items: RawHarvestedQuestion[] = [];
    if (meta.site === "vantelum") items = extractVantelumQuestionsFromHtml(result.text, meta.url);
    else if (meta.site === "skolra") items = extractSkolraQuestionsFromHtml(result.text, meta.url);
    else items = extractVarsityQuestionsFromHtml(result.text, meta.url);
    return { items, nextPage: 2, completed: true, fetches };
  };

  const queue = candidates;
  const worker = async () => {
    while (true) {
      if (budgetExhausted || Date.now() >= options.deadlineEpochMs) return;
      const cursor = queue.shift();
      if (!cursor) return;
      const meta = parseStreamKey(cursor.cursorKey);
      if (!meta) {
        cursor.status = "completed";
        cursor.updatedAt = new Date().toISOString();
        changedSinceSave++;
        continue;
      }
      const host = siteHost(meta.site);
      if (hostBlocked.has(host) || breaker.isOpen(meta.url)) continue;

      let outcome: StreamOutcome;
      try {
        outcome = await processStream(cursor, meta);
      } catch (err) {
        console.warn(`[NgQbanks] Stream error ${cursor.cursorKey}:`, String((err as Error)?.message ?? err).slice(0, 160));
        outcome = {
          items: [],
          nextPage: cursor.nextPage ?? 1,
          completed: false,
          blocked: { reason: `exception: ${String((err as Error)?.message ?? err).slice(0, 120)}`, host, waf: false },
          fetches: 0,
        };
      }

      // A zero-fetch outcome means the shared budget ran out before this
      // stream could start; leave the cursor untouched and stop the worker.
      if (outcome.fetches === 0 && budgetExhausted) {
        return;
      }

      let added = 0;
      if (outcome.items.length > 0) {
        const stats = await ingestSerialized(outcome.items);
        const count = outcome.items.length;
        added = count;
        fetched += count;
        newCanonical += stats.newCanonical;
        clonesLinked += stats.clonesLinked;
        keyConflicts += stats.keyConflicts;
      }

      if (outcome.blocked) {
        markCursorBlocked(cursor, outcome.blocked.reason, outcome.blocked.waf === true);
      } else if (outcome.completed) {
        markCursorSuccess(cursor, outcome.nextPage, true, added);
      } else {
        // Partial progress or budget boundary: stay active at nextPage.
        if (outcome.nextPage !== (cursor.nextPage ?? 1) || added > 0) {
          markCursorSuccess(cursor, outcome.nextPage, false, added);
        }
      }
      changedSinceSave++;
      processedStreams++;
      if (outcome.items.length > 0) {
        console.log(
          `[NgQbanks] ${meta.site} ${meta.examBody} ${meta.subjectSlug} ${meta.examYear}: ${outcome.items.length} Qs (cursor p.${cursor.nextPage}, ${outcome.completed ? "done" : outcome.blocked ? "blocked" : "partial"})`
        );
      } else if (processedStreams % 25 === 0) {
        console.log(
          `[NgQbanks] Progress: ${processedStreams}/${totalCandidates} streams, ${fetched} Qs, +${newCanonical} canonical, budget ${budgetUsed}/${maxFetches}`
        );
      }

      if (changedSinceSave >= 20) {
        changedSinceSave = 0;
        await persistCursors();
        await breaker.flush();
      }
    }
  };

  if (candidates.length > 0) {
    await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker()));
  }
  await ingestChain;

  // Any cursor left active on a host that was blocked mid-run (WAF, repeated
  // timeouts) must carry its own retry-after, otherwise the relay keeps
  // counting it as runnable and spins through zero-yield legs.
  for (const c of cursorMap.values()) {
    if (c.source !== SOURCE || c.status !== "active") continue;
    const meta = parseStreamKey(c.cursorKey);
    if (!meta) continue;
    const host = siteHost(meta.site);
    if (hostBlocked.has(host)) {
      markCursorBlocked(c, `host blocked this run: ${host}`, breaker.isOpen(meta.url));
      changedSinceSave++;
    } else if (breaker.isOpen(meta.url)) {
      markCursorBlocked(c, `host circuit open: ${host}`, true);
      changedSinceSave++;
    }
  }

  await breaker.flush();
  await persistCursors();

  let runnableRemaining = 0;
  const nowAfter = Date.now();
  for (const c of cursorMap.values()) {
    if (c.source !== SOURCE || c.status !== "active") continue;
    if (c.nextRetryAfter) {
      const t = Date.parse(c.nextRetryAfter);
      if (Number.isFinite(t) && t > nowAfter) continue;
    }
    const meta = parseStreamKey(c.cursorKey);
    if (!meta) continue;
    if (breaker.isOpen(meta.url)) continue;
    runnableRemaining++;
  }
  const hasMoreWork = runnableRemaining > 0;

  console.log(
    `[NgQbanks] Done: ${processedStreams}/${totalCandidates} streams, ${fetched} fetched (+${newCanonical} canonical, ${clonesLinked} clones, ${keyConflicts} conflicts), ${budgetUsed} fetches, ${runnableRemaining} streams remain.`
  );

  return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
