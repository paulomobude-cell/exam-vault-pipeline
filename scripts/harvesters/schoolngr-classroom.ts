import * as cheerio from "cheerio";
import { RawHarvestedQuestion } from "../lib/types.js";
import { cleanHtmlFragmentToMd, normalizeExamBody } from "../lib/normalize.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";
import { USER_AGENT_POOL } from "../lib/http.js";

interface SchoolNgrSubjectStream {
  slug: string;
  subjectCode: string;
}

const SCHOOLNGR_BASE = "https://www.schoolngr.com";

const SCHOOLNGR_STREAMS: SchoolNgrSubjectStream[] = [
  { slug: "english-language", subjectCode: "ENG" },
  { slug: "mathematics", subjectCode: "MTH" },
  { slug: "physics", subjectCode: "PHY" },
  { slug: "chemistry", subjectCode: "CHM" },
  { slug: "biology", subjectCode: "BIO" },
  { slug: "economics", subjectCode: "ECO" },
  { slug: "government", subjectCode: "GOV" },
  { slug: "commerce", subjectCode: "COM" },
  { slug: "accounts-principles-of-accounts", subjectCode: "ACC" },
  { slug: "literature-in-english", subjectCode: "LIT" },
  { slug: "christian-religious-studies-crs", subjectCode: "CRS" },
  { slug: "islamic-religious-studies", subjectCode: "IRS" },
  { slug: "agricultural-science", subjectCode: "AGR" },
  { slug: "geography", subjectCode: "GEO" },
  { slug: "history", subjectCode: "HIS" },
  { slug: "civic-education", subjectCode: "CIV" },
  { slug: "further-maths", subjectCode: "FUR_MTH" },
  { slug: "computer-studies", subjectCode: "CSC" },
  { slug: "data-processing", subjectCode: "DPR" },
  { slug: "food-and-nutrition", subjectCode: "FDN" },
  { slug: "home-management", subjectCode: "HMG" },
  { slug: "technical-drawing", subjectCode: "TDR" },
  { slug: "marketing", subjectCode: "MKT" },
  { slug: "french", subjectCode: "FRE" },
  { slug: "yoruba", subjectCode: "YOR" },
  { slug: "igbo", subjectCode: "IGB" },
  { slug: "hausa", subjectCode: "HAU" },
  { slug: "arabic", subjectCode: "ARB" },
  { slug: "music", subjectCode: "MUS" },
  { slug: "fine-arts", subjectCode: "ART" },
  { slug: "visual-art", subjectCode: "ART" },
  { slug: "art", subjectCode: "ART" },
  { slug: "physical-education", subjectCode: "PHE" },
  { slug: "animal-husbandry", subjectCode: "AGR" },
  { slug: "fisheries", subjectCode: "AGR" },
  { slug: "bookkeeping", subjectCode: "ACC" },
  { slug: "office-practice", subjectCode: "COM" },
  { slug: "insurance", subjectCode: "COM" },
  { slug: "lekki-headmaster", subjectCode: "ENG" },
  { slug: "life-changer", subjectCode: "ENG" },
  { slug: "sweet-sixteen", subjectCode: "ENG" },
  { slug: "wounds-to-wings", subjectCode: "ENG" },
  { slug: "general-paper", subjectCode: "ENG" },
];

const EXCLUDED_JUNIOR_EXAM_REGEX = /\b(?:BECE|NCEE|JSS|PRIMARY|COMMON\s+ENTRANCE)\b/i;

export function parseSchoolNgrListingPage(
  html: string,
  slug: string,
  subjectCode: string,
  pageNum: number
): { questions: RawHarvestedQuestion[]; rawBlockCount: number } {
  const $ = cheerio.load(html);
  const blocks = $(".question-block");
  const questions: RawHarvestedQuestion[] = [];

  blocks.each((idx, el) => {
    const $b = $(el);

    const yearTagText = $b.find(".question-year").text().trim();
    if (EXCLUDED_JUNIOR_EXAM_REGEX.test(yearTagText)) return;

    const { examBody, institutionCode } = normalizeExamBody(yearTagText || "JAMB");
    const yearMatch = yearTagText.match(/(19[789]\d|20[012]\d)/);
    const examYear = yearMatch ? Number.parseInt(yearMatch[1], 10) : 0;

    const titleText = $b.find(".question-title").text().trim();
    const numMatch = titleText.match(/(\d+)/);
    const questionNumber = numMatch ? Number.parseInt(numMatch[1], 10) : (pageNum - 1) * 5 + idx + 1;

    const viewHref = ($b.find("a.view-answer-btn").attr("href") ?? "").trim();
    const idMatch = viewHref.match(/\/(\d+)(?:[/?#]|$)/);
    const qId = idMatch ? idMatch[1] : `p${pageNum}_${idx}`;

    const $qText = $b.find(".question-text").first();
    const imageUrls: string[] = [];
    $qText.find("img[src]").each((_, img) => {
      const rawSrc = ($(img).attr("src") ?? "").trim();
      if (!rawSrc || rawSrc.startsWith("data:")) return;
      try {
        imageUrls.push(new URL(rawSrc, SCHOOLNGR_BASE).toString());
      } catch {
        // ignore invalid image URL
      }
    });

    const stemMd = cleanHtmlFragmentToMd($qText.html() ?? "");
    if (stemMd.length < 6) return;

    const options: Array<{ key: string; textMd: string }> = [];
    let answerKey: string | null = null;
    $b.find(".quiz-options li[data-option], .options li[data-option]").each((_, li) => {
      const $li = $(li);
      const key = ($li.attr("data-option") ?? "").trim().toUpperCase();
      if (!/^[A-E]$/.test(key)) return;
      if ($li.attr("data-correct") === "true") {
        answerKey = key;
      }
      const $clone = $li.clone();
      $clone.find(".option-label").remove();
      const textMd = cleanHtmlFragmentToMd($clone.html() ?? "")
        .replace(/^[A-Ea-e][.):\s]+\s*/, "")
        .trim();
      if (textMd) {
        options.push({ key, textMd });
      }
    });

    if (options.length < 2) return;
    if (answerKey && !options.some((o) => o.key === answerKey)) {
      answerKey = null;
    }

    questions.push({
      sourceId: `schoolngr:${slug}:${qId}`,
      examBody,
      institutionCode,
      examYear,
      questionNumber,
      subjectCode,
      paperType: "OBJ",
      passageText: null,
      sectionInstruction: null,
      stemMd,
      options,
      answerKey,
      explanationMd: null,
      topicSlug: null,
      imageUrls,
    });
  });

  return { questions, rawBlockCount: blocks.length };
}

async function fetchSchoolNgrPage(
  slug: string,
  page: number,
  ua: string
): Promise<{ status: number; html: string | null }> {
  const url = `${SCHOOLNGR_BASE}/classroom/${slug}?page=${page}`;
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": ua,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-NG,en;q=0.9",
      },
      signal: AbortSignal.timeout(14_000),
    });
    if (!res.ok) return { status: res.status, html: null };
    return { status: res.status, html: await res.text() };
  } catch {
    return { status: 0, html: null };
  }
}

export async function harvestSchoolNgrClassroom(
  ingestor: VaultIngestor,
  options: { maxPagesThisRun?: number; pagesPerSubjectSlice?: number; concurrency?: number; deadlineEpochMs?: number } = {}
) {
  const maxPagesThisRun = options.maxPagesThisRun ?? 600;
  const pagesPerSubjectSlice = options.pagesPerSubjectSlice ?? 60;
  const concurrency = Math.max(1, Math.min(6, options.concurrency ?? 4));
  const deadlineEpochMs = options.deadlineEpochMs ?? Date.now() + 45 * 60 * 1000;
  const ua = USER_AGENT_POOL[Math.floor(Date.now() / 60_000) % USER_AGENT_POOL.length];

  const cursors = await loadCursors();
  const cursorMap = new Map(cursors.map((c) => [c.cursorKey, c]));

  let pagesCrawled = 0;
  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let hasMoreWork = false;
  let consecutiveNetErrors = 0;
  let rateLimited = false;

  // Sort active streams by lowest nextPage first so all subjects progress evenly
  const orderedStreams = [...SCHOOLNGR_STREAMS]
    .filter((s) => cursorMap.get(`schoolngr:${s.slug}`)?.status !== "completed")
    .sort((a, b) => {
      const pa = cursorMap.get(`schoolngr:${a.slug}`)?.nextPage ?? 1;
      const pb = cursorMap.get(`schoolngr:${b.slug}`)?.nextPage ?? 1;
      return pa - pb;
    });

  for (const stream of orderedStreams) {
    if (rateLimited || pagesCrawled >= maxPagesThisRun || Date.now() >= deadlineEpochMs) {
      hasMoreWork = true;
      break;
    }

    const cursorKey = `schoolngr:${stream.slug}`;
    const existing = cursorMap.get(cursorKey);
    let nextPage = Math.max(1, existing?.nextPage ?? 1);
    let totalHarvested = existing?.totalHarvested ?? 0;

    const sliceLimit = Math.min(pagesPerSubjectSlice, maxPagesThisRun - pagesCrawled);
    const sliceBatch: RawHarvestedQuestion[] = [];
    let streamExhausted = false;
    let slicePages = 0;

    while (slicePages < sliceLimit && Date.now() < deadlineEpochMs && !rateLimited && !streamExhausted) {
      const waveSize = Math.min(concurrency, sliceLimit - slicePages);
      const wavePages = Array.from({ length: waveSize }, (_, i) => nextPage + i);
      const results = await Promise.all(wavePages.map((p) => fetchSchoolNgrPage(stream.slug, p, ua)));

      let pagesAdvancedInWave = 0;
      for (let i = 0; i < results.length; i++) {
        const pageNum = wavePages[i];
        const res = results[i];

        if (res.status === 403 || res.status === 429 || res.status === 503) {
          console.warn(`[SchoolNGR] HTTP ${res.status} on ${stream.slug}?page=${pageNum} — pausing for this run.`);
          rateLimited = true;
          break;
        }
        if (!res.html) {
          consecutiveNetErrors++;
          if (consecutiveNetErrors >= 4) {
            console.warn(`[SchoolNGR] 4 consecutive network errors — pausing for this run.`);
            rateLimited = true;
          }
          break;
        }
        consecutiveNetErrors = 0;
        pagesCrawled++;
        slicePages++;
        pagesAdvancedInWave++;

        const { questions, rawBlockCount } = parseSchoolNgrListingPage(
          res.html,
          stream.slug,
          stream.subjectCode,
          pageNum
        );
        if (rawBlockCount === 0) {
          streamExhausted = true;
          break;
        }
        sliceBatch.push(...questions);
      }

      nextPage += pagesAdvancedInWave;
      if (!streamExhausted && !rateLimited && slicePages < sliceLimit) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }

    if (sliceBatch.length > 0) {
      const stats = await ingestor.ingestBatch(sliceBatch);
      fetched += sliceBatch.length;
      totalHarvested += sliceBatch.length;
      newCanonical += stats.newCanonical;
      clonesLinked += stats.clonesLinked;
      keyConflicts += stats.keyConflicts;
      console.log(
        `[SchoolNGR] ${stream.slug} (${stream.subjectCode}) p.${nextPage - slicePages}..${nextPage - 1}: ${sliceBatch.length} Qs (+${stats.newCanonical} new, ${stats.clonesLinked} clones)`
      );
    }

    await upsertCursor({
      cursorKey,
      source: "schoolngr",
      subjectCode: stream.subjectCode,
      examBody: "MULTI",
      nextPage,
      totalHarvested,
      status: streamExhausted ? "completed" : "active",
      updatedAt: new Date().toISOString(),
    });

    if (!streamExhausted) hasMoreWork = true;
  }

  return { pagesCrawled, fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
