import * as cheerio from "cheerio";
import pLimit from "p-limit";
import { RawHarvestedQuestion } from "../lib/types.js";
import { fetchHtmlWithFallback } from "../lib/http.js";
import { cleanHtmlFragmentToMd, normalizeExamBody } from "../lib/normalize.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

/**
 * Nigerian Scholars (`https://nigerianscholars.com/past-questions/{subject}/`)
 * Zero-key public HTML harvester for JAMB, WAEC, NECO, and Post-UTME (UNILAG, UI, OAU, UNILORIN, etc.)
 * Crawls subject pagination & individual `/past-questions/{subject}/question/{id}/` detail pages.
 */
const NS_SUBJECTS: Array<{ slug: string; code: string }> = [
  { slug: "english-language", code: "ENG" },
  { slug: "use-of-english", code: "ENG" },
  { slug: "general-paper", code: "ENG" },
  { slug: "mathematics", code: "MTH" },
  { slug: "physics", code: "PHY" },
  { slug: "chemistry", code: "CHM" },
  { slug: "biology", code: "BIO" },
  { slug: "economics", code: "ECO" },
  { slug: "government", code: "GOV" },
  { slug: "literature-in-english", code: "LIT" },
  { slug: "commerce", code: "COM" },
  { slug: "accounting", code: "ACC" },
  { slug: "christian-religious-knowledge", code: "CRS" },
  { slug: "islamic-religious-knowledge", code: "IRS" },
  { slug: "agricultural-science", code: "AGR" },
  { slug: "geography", code: "GEO" },
];

export function parseNigerianScholarsQuestionHtml(
  html: string,
  url: string,
  fallbackSubjectCode: string
): RawHarvestedQuestion | null {
  const $ = cheerio.load(html);
  const idMatch = url.match(/\/question\/(\d+)/i);
  const qId = idMatch ? idMatch[1] : url.replace(/[^a-z0-9]/gi, "").slice(-16);

  const pageTitle = $("title").text();
  const breadcrumbText = $(".breadcrumb, .breadcrumbs, .post-meta, .question-meta, h1, h2").text();
  const combinedMeta = `${pageTitle} ${breadcrumbText}`;

  const { examBody, institutionCode } = normalizeExamBody(combinedMeta);
  const yearMatch = combinedMeta.match(/\b(19[789]\d|20[012]\d)\b/);
  const examYear = yearMatch ? Number.parseInt(yearMatch[1], 10) : 0;

  // Locate primary question stem across NigerianScholars / Ulearngo card templates
  let stemHtml =
    $(".question-text, .question-content, .question-stem, .q-text, .single-question .entry-content > p")
      .first()
      .html() ?? "";

  if (!stemHtml) {
    const mainCard = $("article, .question-card, .card-body, .entry-content").first();
    stemHtml = mainCard.find("p").first().html() ?? "";
  }

  const stemMd = cleanHtmlFragmentToMd(stemHtml).replace(/^(?:Question\s*\d*[:.)\s]*)/i, "").trim();
  if (stemMd.length < 5) return null;

  // Extract options A-E from list items, radio labels, or option cards
  const options: Array<{ key: string; textMd: string }> = [];
  const letters = ["A", "B", "C", "D", "E"];
  let detectedCorrectKey: string | null = null;

  const optionEls = $(
    ".question-options li, .options-list li, .ans-option, .option-item, .q-option, ul.options li, ol[type='A'] li, ol[type='a'] li"
  );

  if (optionEls.length >= 2) {
    optionEls.each((idx, el) => {
      if (idx >= 5) return;
      const $el = $(el);
      const raw = cleanHtmlFragmentToMd($el.html() ?? "");
      const m = raw.match(/^([A-Ea-e])[.):\-\s]+([\s\S]+)$/);
      const key = m ? m[1].toUpperCase() : letters[idx];
      const textMd = (m ? m[2] : raw).trim();

      if (
        $el.hasClass("correct") ||
        $el.hasClass("is-correct") ||
        $el.hasClass("right-answer") ||
        $el.find(".correct, .fa-check, .badge-success").length > 0
      ) {
        detectedCorrectKey = key;
      }
      if (textMd) options.push({ key, textMd });
    });
  } else {
    // Fallback: scan list items across main content starting with A. / B. / C. / D.
    $("article li, .card-body li, .entry-content li").each((_, li) => {
      const txt = cleanHtmlFragmentToMd($(li).html() ?? "");
      const m = txt.match(/^([A-Ea-e])[.)\s]+([\s\S]+)$/);
      if (m && options.length < 5 && !options.some((o) => o.key === m[1].toUpperCase())) {
        options.push({ key: m[1].toUpperCase(), textMd: m[2].trim() });
      }
    });
  }

  if (options.length < 2) return null;

  const fullText = $.root().text();
  if (!detectedCorrectKey) {
    const ansMatch =
      fullText.match(/(?:Correct\s+(?:Option|Answer)|Answer\s*Key|Right\s+Answer)\s*[:\-is\s]*\n*\s*\(?([A-Ea-e])\)?\b/i) ??
      fullText.match(/\bOption\s+([A-Ea-e])\s+is\s+(?:the\s+)?correct/i);
    if (ansMatch) detectedCorrectKey = ansMatch[1].toUpperCase();
  }

  let explanationMd: string | null = null;
  const expEl = $(".explanation, .answer-explanation, .solution-box, .question-explanation").first();
  if (expEl.length > 0) {
    explanationMd = cleanHtmlFragmentToMd(expEl.html() ?? "")
      .replace(/^Explanation\s*[:\-]?\s*/i, "")
      .trim();
  }

  let passageText: string | null = null;
  const pasEl = $(".passage, .comprehension-passage, .question-passage").first();
  if (pasEl.length > 0) {
    passageText = cleanHtmlFragmentToMd(pasEl.html() ?? "");
  }

  const imageUrls: string[] = [];
  $("article img, .question-card img, .question-content img").each((_, img) => {
    const src = $(img).attr("src");
    if (src && !/logo|avatar|icon|banner|ulearngo|play-store|app-store/i.test(src)) {
      imageUrls.push(src.startsWith("http") ? src : `https://nigerianscholars.com${src}`);
    }
  });

  return {
    sourceId: `nigerianscholars:${fallbackSubjectCode}:${qId}`,
    sourceUrl: url,
    examBody,
    institutionCode,
    examYear,
    questionNumber: 0,
    subjectCode: fallbackSubjectCode,
    paperType: "OBJ",
    passageText,
    stemMd,
    options,
    answerKey: detectedCorrectKey,
    explanationMd: explanationMd || null,
    imageUrls,
  };
}

export async function harvestNigerianScholars(
  ingestor: VaultIngestor,
  options: { subjectFilter?: string; maxPagesThisRun: number; deadlineEpochMs: number }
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
    ? NS_SUBJECTS.filter(
        (s) => s.code === options.subjectFilter!.toUpperCase() || s.slug === options.subjectFilter!.toLowerCase()
      )
    : NS_SUBJECTS;

  outer: for (const subj of subjects) {
    const cursorKey = `nigerianscholars:${subj.slug}`;
    const existing = cursorMap.get(cursorKey);
    if (existing?.status === "completed") continue;

    let pageNum = existing?.nextPage ?? 1;
    let cumulative = existing?.totalHarvested ?? 0;

    while (true) {
      if (pagesCrawled >= options.maxPagesThisRun || Date.now() >= options.deadlineEpochMs) {
        hasMoreWork = true;
        break outer;
      }

      const listUrl =
        pageNum === 1
          ? `https://nigerianscholars.com/past-questions/${subj.slug}/`
          : `https://nigerianscholars.com/past-questions/${subj.slug}/page/${pageNum}/`;

      console.log(`[NigerianScholars] Crawling ${subj.slug} (${subj.code}) page ${pageNum}...`);
      const { html, blocked, status } = await fetchHtmlWithFallback(listUrl);

      if (status === 404) {
        await upsertCursor({
          cursorKey,
          source: "nigerian-scholars",
          subjectCode: subj.code,
          examBody: "MULTI",
          nextPage: pageNum,
          totalHarvested: cumulative,
          status: "completed",
          updatedAt: new Date().toISOString(),
        });
        break;
      }

      if (blocked || !html) {
        await upsertCursor({
          cursorKey,
          source: "nigerian-scholars",
          subjectCode: subj.code,
          examBody: "MULTI",
          nextPage: pageNum,
          totalHarvested: cumulative,
          status: "blocked",
          updatedAt: new Date().toISOString(),
        });
        break;
      }

      const $ = cheerio.load(html);
      const questionLinks = new Set<string>();

      $('a[href*="/past-questions/"]').each((_, a) => {
        const href = $(a).attr("href") ?? "";
        if (/\/question\/\d+\/?/i.test(href)) {
          questionLinks.add(href.startsWith("http") ? href : `https://nigerianscholars.com${href}`);
        }
      });

      const items: RawHarvestedQuestion[] = [];

      // Case 1: Listing links out to individual `/question/{id}/` pages
      if (questionLinks.size > 0) {
        const limit = pLimit(2);
        const parsedResults = await Promise.all(
          Array.from(questionLinks).map((qUrl) =>
            limit(async () => {
              await new Promise((r) => setTimeout(r, 350 + Math.floor(Math.random() * 300)));
              const detail = await fetchHtmlWithFallback(qUrl);
              if (!detail.html) return null;
              return parseNigerianScholarsQuestionHtml(detail.html, qUrl, subj.code);
            })
          )
        );
        for (const q of parsedResults) if (q) items.push(q);
      } else {
        // Case 2: Questions rendered inline on the archive page
        const singleParsed = parseNigerianScholarsQuestionHtml(html, listUrl, subj.code);
        if (singleParsed) items.push(singleParsed);
      }

      if (items.length === 0) {
        await upsertCursor({
          cursorKey,
          source: "nigerian-scholars",
          subjectCode: subj.code,
          examBody: "MULTI",
          nextPage: pageNum,
          totalHarvested: cumulative,
          status: "completed",
          updatedAt: new Date().toISOString(),
        });
        break;
      }

      const stats = await ingestor.ingestBatch(items);
      pagesCrawled++;
      fetched += items.length;
      cumulative += items.length;
      newCanonical += stats.newCanonical;
      clonesLinked += stats.clonesLinked;
      keyConflicts += stats.keyConflicts;

      const hasNext =
        $(`a[href*="/page/${pageNum + 1}/"]`).length > 0 ||
        $(`a[href*="page=${pageNum + 1}"]`).length > 0 ||
        $('a.next, a[rel="next"]').length > 0;

      await upsertCursor({
        cursorKey,
        source: "nigerian-scholars",
        subjectCode: subj.code,
        examBody: "MULTI",
        nextPage: pageNum + 1,
        totalHarvested: cumulative,
        status: hasNext ? "active" : "completed",
        updatedAt: new Date().toISOString(),
      });

      if (!hasNext) break;
      pageNum++;
      await new Promise((r) => setTimeout(r, 700 + Math.floor(Math.random() * 500)));
    }
  }

  return { pagesCrawled, fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
