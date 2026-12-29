import * as cheerio from "cheerio";
import pLimit from "p-limit";
import { ExamBody, RawHarvestedQuestion } from "../lib/types.js";
import {
  fetchHtmlWithFallback,
  isHostCircuitOpen,
  loadRuntimeConfigSync,
  recordHostOutcome,
} from "../lib/http.js";
import { cleanHtmlFragmentToMd, normalizeExamBody } from "../lib/normalize.js";
import { loadCursors, recordCursorBlock, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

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

const NON_EMPTY_CORE_SUBJECTS = new Set([
  "ENG",
  "MTH",
  "PHY",
  "CHM",
  "BIO",
  "ECO",
  "GOV",
  "LIT",
  "COM",
  "ACC",
  "CRS",
  "AGR",
  "GEO",
  "CIV",
  "IRS",
]);

const EXAM_FILTERS: Array<{ param: string; body: ExamBody }> = [
  { param: "jamb", body: "JAMB" },
  { param: "waec", body: "WAEC" },
  { param: "neco", body: "NECO" },
  { param: "post-utme", body: "POST_UTME" },
];

async function fetchQuestionDetail(detailUrl: string): Promise<{
  answerKey: string | null;
  explanationMd: string | null;
  passageText: string | null;
  extraImages: string[];
}> {
  const { html } = await fetchHtmlWithFallback(detailUrl, { adapterName: "public-classroom" });
  if (!html) return { answerKey: null, explanationMd: null, passageText: null, extraImages: [] };

  const $ = cheerio.load(html);
  const bodyText = $.root().text();

  let answerKey: string | null = null;
  const ansMatch =
    bodyText.match(/Correct\s+(?:Option|Answer)\s*[:.\-\s]*\n*\s*([A-Ea-e])\b/i) ??
    bodyText.match(/The\s+correct\s+answer\s+is\s+([A-Ea-e])\b/i);
  if (ansMatch) {
    answerKey = ansMatch[1].toUpperCase();
  }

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

async function scrapeClassroomListingPage(
  subjectSlug: string,
  subjectCode: string,
  examParam: string,
  fallbackExamBody: ExamBody,
  pageNum: number,
  requestDelayMs: number
): Promise<{ items: RawHarvestedQuestion[]; hasNextPage: boolean; blocked: boolean }> {
  const listUrl = `https://myschool.ng/classroom/${subjectSlug}?exam_type=${examParam}&page=${pageNum}`;
  const { html, blocked, status } = await fetchHtmlWithFallback(listUrl, { adapterName: "public-classroom" });
  if (blocked) return { items: [], hasNextPage: false, blocked: true };
  if (status === 404 || !html) return { items: [], hasNextPage: false, blocked: false };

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

  const cardEls = $(".question-item, .media").filter((_, el) => {
    const t = $(el).text();
    return /View Explanation/i.test(t) || /Question\s+\d+/i.test(t);
  });

  cardEls.each((idx, card) => {
    const $card = $(card);
    const detailHref =
      $card
        .find('a[href*="/classroom/"]')
        .filter((_, a) => /\/\d+/.test($(a).attr("href") ?? ""))
        .first()
        .attr("href") ?? null;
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
      if (m && m[2].trim()) {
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

    if (stemMd.length >= 6 && !/\*{2,}\s*incomplete\b/i.test(stemMd)) {
      rawCards.push({ qId, detailUrl, examTag, year, qNum, stemMd, options, images });
    }
  });

  if (rawCards.length === 0) {
    // Guard against captive/challenge HTTP-200 pages that slipped past transport checks on page 1:
    // Core JAMB/WAEC/NECO subjects on myschool.ng ALWAYS have page-1 cards; 0 cards on page 1 = soft block.
    const isCoreExam = examParam === "jamb" || examParam === "waec" || examParam === "neco";
    if (pageNum === 1 && isCoreExam && NON_EMPTY_CORE_SUBJECTS.has(subjectCode)) {
      console.warn(
        `[Classroom] Suspicious 0-card HTTP-200 on ${subjectCode} (${examParam}) page 1 — treating as soft block instead of marking completed.`
      );
      recordHostOutcome(listUrl, true);
      return { items: [], hasNextPage: false, blocked: true };
    }
    return { items: [], hasNextPage: false, blocked: false };
  }

  const fetchDetails = process.env.FETCH_CLASSROOM_DETAILS === "true";
  const limit = pLimit(2);
  const items = (
    await Promise.all(
      rawCards.map((c) =>
        limit(async () => {
          let detail: {
            answerKey: string | null;
            explanationMd: string | null;
            passageText: string | null;
            extraImages: string[];
          } = { answerKey: null, explanationMd: null, passageText: null, extraImages: [] };

          if (fetchDetails && c.detailUrl) {
            await new Promise((r) => setTimeout(r, requestDelayMs + Math.floor(Math.random() * 250)));
            detail = await fetchQuestionDetail(c.detailUrl);
          }

          if (detail.answerKey && /^[A-E]$/.test(detail.answerKey) && c.options.length < 2) {
            return null;
          }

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
          } as RawHarvestedQuestion;
        })
      )
    )
  ).filter((x): x is RawHarvestedQuestion => x !== null);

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
  const cfg = loadRuntimeConfigSync();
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

  outer: for (const subj of subjects) {
    for (const ex of EXAM_FILTERS) {
      if (isHostCircuitOpen("https://myschool.ng")) {
        break outer;
      }

      const cursorKey = `classroom:${subj.code}:${ex.param}`;
      const existing = cursorMap.get(cursorKey);
      if (
        existing?.status === "completed" ||
        existing?.status === "blocked" ||
        existing?.status === "asn_quarantined"
      ) {
        continue;
      }

      let pageNum = existing?.nextPage ?? 1;
      let cumulative = existing?.totalHarvested ?? 0;

      while (true) {
        if (pagesCrawled >= options.maxPagesThisRun || Date.now() >= options.deadlineEpochMs) {
          hasMoreWork = true;
          break outer;
        }

        console.log(`[Classroom] Crawling ${subj.code} (${ex.body}) page ${pageNum}...`);
        const res = await scrapeClassroomListingPage(
          subj.slug,
          subj.code,
          ex.param,
          ex.body,
          pageNum,
          cfg.requestDelayMs
        );

        if (res.blocked) {
          await recordCursorBlock(
            {
              cursorKey,
              source: "public-classroom",
              subjectCode: subj.code,
              examBody: ex.body,
              nextPage: pageNum,
              totalHarvested: cumulative,
            },
            existing
          );
          if (isHostCircuitOpen("https://myschool.ng")) {
            for (const s2 of subjects) {
              for (const e2 of EXAM_FILTERS) {
                const k2 = `classroom:${s2.code}:${e2.param}`;
                const ex2 = cursorMap.get(k2);
                if (!ex2 || ex2.status === "active") {
                  await recordCursorBlock(
                    {
                      cursorKey: k2,
                      source: "public-classroom",
                      subjectCode: s2.code,
                      examBody: e2.body,
                      nextPage: ex2?.nextPage ?? 1,
                      totalHarvested: ex2?.totalHarvested ?? 0,
                    },
                    ex2
                  );
                }
              }
            }
            break outer;
          }
          break;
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
            consecutiveBlocks: 0,
            nextRetryAfter: null,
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
          consecutiveBlocks: 0,
          nextRetryAfter: null,
          updatedAt: new Date().toISOString(),
        });

        if (!res.hasNextPage) break;
        pageNum++;
        await new Promise((r) => setTimeout(r, cfg.requestDelayMs + Math.floor(Math.random() * 500)));
      }
    }
  }

  return { pagesCrawled, fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
