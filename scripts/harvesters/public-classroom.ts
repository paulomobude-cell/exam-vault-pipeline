import * as cheerio from "cheerio";
import pLimit from "p-limit";
import { Browser, chromium } from "playwright";
import { ExamBody, RawHarvestedQuestion } from "../lib/types.js";
import { cleanHtmlFragmentToMd, normalizeExamBody } from "../lib/normalize.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

/**
 * Full subject matrix on public classroom archives (JAMB, WAEC, NECO, Post-UTME).
 * Crawls incrementally page-by-page using persistent Git cursors in vault/ledger/cursors.json.
 */
export const CLASSROOM_SUBJECTS: Array<{ slug: string; code: string }> = [
  { slug: "english-language", code: "ENG" },
  { slug: "mathematics", code: "MTH" },
  { slug: "physics", code: "PHY" },
  { slug: "chemistry", code: "CHM" },
  { slug: "biology", code: "BIO" },
  { slug: "economics", code: "ECO" },
  { slug: "government", code: "GOV" },
  { slug: "literature-in-english", code: "LIT" },
  { slug: "commerce", code: "COM" },
  { slug: "accounts-principles-of-accounts", code: "ACC" },
  { slug: "christian-religious-knowledge-crk", code: "CRS" },
  { slug: "agricultural-science", code: "AGR" },
  { slug: "geography", code: "GEO" },
  { slug: "civic-education", code: "CIV" },
  { slug: "further-mathematics", code: "FUR_MTH" },
  { slug: "islamic-religious-knowledge-irk", code: "IRS" },
  { slug: "history", code: "HIS" },
  { slug: "computer-studies", code: "CSC" },
  { slug: "data-processing", code: "DPR" },
];

const EXAM_FILTERS: Array<{ param: string; body: ExamBody }> = [
  { param: "jamb", body: "JAMB" },
  { param: "waec", body: "WAEC" },
  { param: "neco", body: "NECO" },
  { param: "post-utme", body: "POST_UTME" },
];

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

let sharedBrowser: Browser | null = null;

async function fetchHtmlWithFallback(url: string): Promise<{ html: string | null; blocked: boolean }> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-NG,en-US;q=0.9,en;q=0.8",
      },
      signal: AbortSignal.timeout(20_000),
    });

    if (res.status === 404) return { html: null, blocked: false };
    if (res.ok) {
      const text = await res.text();
      if (!text.includes("Just a moment...") && !text.includes("cf-browser-verification")) {
        return { html: text, blocked: false };
      }
    }
  } catch {
    // Fall through to headless Chromium
  }

  // Fallback to Playwright Chromium if plain HTTP hit a JS challenge
  try {
    if (!sharedBrowser) {
      sharedBrowser = await chromium.launch({ headless: true });
    }
    const context = await sharedBrowser.newContext({ userAgent: BROWSER_UA });
    const page = await context.newPage();
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(1500);
    const html = await page.content();
    await context.close();

    if (resp && resp.status() === 404) return { html: null, blocked: false };
    if (html.includes("Just a moment...") || html.includes("Access denied")) {
      return { html: null, blocked: true };
    }
    return { html, blocked: false };
  } catch {
    return { html: null, blocked: true };
  }
}

export async function closeSharedBrowser() {
  if (sharedBrowser) {
    await sharedBrowser.close().catch(() => {});
    sharedBrowser = null;
  }
}

/**
 * Fetches the individual question detail page to grab the existing published Answer Key,
 * published Explanation, shared Comprehension Passage, and any full-size diagram URLs.
 */
async function fetchQuestionDetail(detailUrl: string): Promise<{
  answerKey: string | null;
  explanationMd: string | null;
  passageText: string | null;
  extraImages: string[];
}> {
  const { html } = await fetchHtmlWithFallback(detailUrl);
  if (!html) return { answerKey: null, explanationMd: null, passageText: null, extraImages: [] };

  const $ = cheerio.load(html);
  const bodyText = $.root().text();

  // Extract "Correct Option: d" or "Correct Answer: B"
  let answerKey: string | null = null;
  const ansMatch =
    bodyText.match(/Correct\s+(?:Option|Answer)\s*[:.\-\s]*\n*\s*([A-Ea-e])\b/i) ??
    bodyText.match(/The\s+correct\s+answer\s+is\s+([A-Ea-e])\b/i);
  if (ansMatch) {
    answerKey = ansMatch[1].toUpperCase();
  }

  // Extract published explanation block (excluding site promo banners)
  let explanationMd: string | null = null;
  $("h4, h5, strong, .text-success").each((_, el) => {
    const heading = $(el).text().trim();
    if (/^(?:Explanation|Correct Option)/i.test(heading) && !explanationMd) {
      const container = $(el).closest("div");
      const rawHtml = container.html() ?? "";
      const cleaned = cleanHtmlFragmentToMd(rawHtml)
        .replace(/Get Myschool's Detailed AI Explanation\.?/gi, "")
        .replace(/^Explanation\s*/i, "")
        .replace(/^Correct\s+Option\s*[A-Ea-e]\.?\s*/i, "")
        .trim();
      if (cleaned && !/^No explanation available/i.test(cleaned)) {
        explanationMd = cleaned;
      }
    }
  });

  // Extract reading passage if present above the question stem
  let passageText: string | null = null;
  $(".card-body, .well, blockquote").each((_, el) => {
    const txt = $(el).text().trim();
    if (
      !passageText &&
      txt.length > 180 &&
      (/Read the passage/i.test(txt) || /passage carefully/i.test(txt) || /answer the question/i.test(txt))
    ) {
      passageText = cleanHtmlFragmentToMd($(el).html() ?? "");
    }
  });

  const extraImages: string[] = [];
  $(".question-desc img, .media-body img, .card-body img").each((_, img) => {
    const src = $(img).attr("src");
    if (src && !/avatar|logo|banner|ads|icon/i.test(src)) {
      extraImages.push(src.startsWith("http") ? src : `https://myschool.ng${src}`);
    }
  });

  return { answerKey, explanationMd, passageText, extraImages };
}

/**
 * Parses a paginated classroom listing page (`?exam_type=...&page=N`)
 */
async function scrapeClassroomListingPage(
  subjectSlug: string,
  subjectCode: string,
  examParam: string,
  fallbackExamBody: ExamBody,
  pageNum: number
): Promise<{ items: RawHarvestedQuestion[]; hasNextPage: boolean; blocked: boolean }> {
  const listUrl = `https://myschool.ng/classroom/${subjectSlug}?exam_type=${examParam}&page=${pageNum}`;
  const { html, blocked } = await fetchHtmlWithFallback(listUrl);
  if (blocked || !html) return { items: [], hasNextPage: false, blocked };

  const $ = cheerio.load(html);
  const rawCards: Array<{
    qId: string;
    detailUrl: string | null;
    examTag: string;
    year: number;
    qNum: number;
    stemMd: string;
    options: Array<{ key: string; textMd: string }>;
    images: string[];
  }> = [];

  // Match question containers across Bootstrap / media-item layouts
  const cardEls = $(".question-item, .media").filter((_, el) => {
    const t = $(el).text();
    return /View Explanation/i.test(t) || /Question\s+\d+/i.test(t);
  });

  cardEls.each((idx, card) => {
    const $card = $(card);
    const detailHref =
      $card.find('a[href*="/classroom/"]').filter((_, a) => /\/\d+/.test($(a).attr("href") ?? "")).first().attr("href") ??
      null;
    const detailUrl = detailHref
      ? detailHref.startsWith("http")
        ? detailHref
        : `https://myschool.ng${detailHref}`
      : null;

    const idMatch = detailUrl?.match(/\/classroom\/[^/]+\/(\d+)/);
    const qId = idMatch ? idMatch[1] : `${examParam}-p${pageNum}-${idx}`;

    const cardText = $card.text();
    const badgeMatch = cardText.match(/\b(jamb|waec|neco|post[\s-]?utme|nabteb)\s+(\d{4})\b/i);
    const examTag = badgeMatch ? badgeMatch[1] : examParam;
    const year = badgeMatch ? Number.parseInt(badgeMatch[2], 10) : 0;

    const qNumMatch = cardText.match(/Question\s+(\d+)/i);
    const qNum = qNumMatch ? Number.parseInt(qNumMatch[1], 10) : idx + 1;

    const descEl = $card.find(".question-desc").first();
    const stemHtml = descEl.length > 0 ? descEl.html() ?? "" : $card.find("p").first().html() ?? "";
    const stemMd = cleanHtmlFragmentToMd(stemHtml);

    const options: Array<{ key: string; textMd: string }> = [];
    $card.find("ul li").each((_, li) => {
      const liMd = cleanHtmlFragmentToMd($(li).html() ?? "");
      const m = liMd.match(/^([A-Ea-e])[.)\s]+([\s\S]+)$/);
      if (m) {
        options.push({ key: m[1].toUpperCase(), textMd: m[2].trim() });
      }
    });

    const images: string[] = [];
    $card.find("img").each((_, img) => {
      const src = $(img).attr("src");
      if (src && !/avatar|logo|banner|ads|icon/i.test(src)) {
        images.push(src.startsWith("http") ? src : `https://myschool.ng${src}`);
      }
    });

    if (stemMd.length >= 4) {
      rawCards.push({ qId, detailUrl, examTag, year, qNum, stemMd, options, images });
    }
  });

  if (rawCards.length === 0) {
    return { items: [], hasNextPage: false, blocked: false };
  }

  // Politely fetch detail pages (concurrency = 2 with jitter) to get the published answer key & explanation
  const limit = pLimit(2);
  const items = await Promise.all(
    rawCards.map((c) =>
      limit(async () => {
        await new Promise((r) => setTimeout(r, 350 + Math.floor(Math.random() * 350)));
        const detail = c.detailUrl
          ? await fetchQuestionDetail(c.detailUrl)
          : { answerKey: null, explanationMd: null, passageText: null, extraImages: [] };

        const { examBody, institutionCode } = normalizeExamBody(c.examTag || fallbackExamBody);
        return {
          sourceId: `classroom:${subjectCode}:${c.qId}`,
          sourceUrl: c.detailUrl ?? listUrl,
          examBody,
          institutionCode,
          examYear: c.year,
          questionNumber: c.qNum,
          subjectCode,
          paperType: c.options.length >= 2 ? "OBJ" : "THEORY",
          passageText: detail.passageText,
          stemMd: c.stemMd,
          options: c.options,
          answerKey: detail.answerKey,
          explanationMd: detail.explanationMd,
          imageUrls: [...c.images, ...detail.extraImages],
        } satisfies RawHarvestedQuestion;
      })
    )
  );

  const hasNextPage = $(`a[href*="page=${pageNum + 1}"]`).length > 0 || $('a[rel="next"]').length > 0;
  return { items, hasNextPage, blocked: false };
}

export async function harvestPublicClassroom(
  ingestor: VaultIngestor,
  options: {
    subjectFilter?: string;
    maxPagesThisRun: number;
    deadlineEpochMs: number;
  }
) {
  const cursors = await loadCursors();
  const cursorMap = new Map(cursors.map((c) => [c.cursorKey, c]));

  let pagesCrawled = 0;
  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let hasMoreWork = false;

  const subjects = options.subjectFilter
    ? CLASSROOM_SUBJECTS.filter(
        (s) => s.code === options.subjectFilter!.toUpperCase() || s.slug === options.subjectFilter!.toLowerCase()
      )
    : CLASSROOM_SUBJECTS;

  try {
    outer: for (const subj of subjects) {
      for (const ex of EXAM_FILTERS) {
        const cursorKey = `classroom:${subj.code}:${ex.param}`;
        const existing = cursorMap.get(cursorKey);
        if (existing?.status === "completed") continue;

        let pageNum = existing?.nextPage ?? 1;
        let cumulative = existing?.totalHarvested ?? 0;

        while (true) {
          if (pagesCrawled >= options.maxPagesThisRun || Date.now() >= options.deadlineEpochMs) {
            hasMoreWork = true;
            break outer;
          }

          console.log(`[Classroom] Crawling ${subj.code} (${ex.body}) page ${pageNum}...`);
          const res = await scrapeClassroomListingPage(subj.slug, subj.code, ex.param, ex.body, pageNum);

          if (res.blocked) {
            console.warn(`[Classroom] Temporary WAF block on ${cursorKey} p.${pageNum}; saving cursor for next window.`);
            await upsertCursor({
              cursorKey,
              source: "public-classroom",
              subjectCode: subj.code,
              examBody: ex.body,
              nextPage: pageNum,
              totalHarvested: cumulative,
              status: "blocked",
              updatedAt: new Date().toISOString(),
            });
            continue;
          }

          if (res.items.length === 0) {
            await upsertCursor({
              cursorKey,
              source: "public-classroom",
              subjectCode: subj.code,
              examBody: ex.body,
              nextPage: pageNum,
              totalHarvested: cumulative,
              status: "completed",
              updatedAt: new Date().toISOString(),
            });
            break;
          }

          const stats = await ingestor.ingestBatch(res.items);
          pagesCrawled++;
          fetched += res.items.length;
          cumulative += res.items.length;
          newCanonical += stats.newCanonical;
          clonesLinked += stats.clonesLinked;
          keyConflicts += stats.keyConflicts;

          const nextStatus = res.hasNextPage ? "active" : "completed";
          await upsertCursor({
            cursorKey,
            source: "public-classroom",
            subjectCode: subj.code,
            examBody: ex.body,
            nextPage: pageNum + 1,
            totalHarvested: cumulative,
            status: nextStatus,
            updatedAt: new Date().toISOString(),
          });

          if (!res.hasNextPage) break;
          pageNum++;
          await new Promise((r) => setTimeout(r, 800 + Math.floor(Math.random() * 600)));
        }
      }
    }
  } finally {
    await closeSharedBrowser();
  }

  return { pagesCrawled, fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
