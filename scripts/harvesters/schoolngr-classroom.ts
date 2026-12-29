import * as cheerio from "cheerio";
import pLimit from "p-limit";
import { RawHarvestedQuestion } from "../lib/types.js";
import { cleanHtmlFragmentToMd, normalizeExamBody } from "../lib/normalize.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";
import { USER_AGENT_POOL } from "../lib/http.js";

interface SchoolNgrSubjectStream {
  /** Path under /classroom/ (e.g. "mathematics" or "post-utme/mathematics") */
  slug: string;
  subjectCode: string;
  /** Optional cursor key override (defaults to `schoolngr:${slug}`) */
  cursorKey?: string;
  /** Fallback exam body when listing badge is omitted (e.g. Post-UTME pages) */
  defaultExamBody?: string;
}

export const SCHOOLNGR_BASE = "https://www.schoolngr.com";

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
  // Dedicated Post-UTME streams (separate ID namespace on SchoolNGR, e.g. /classroom/124/<id>)
  { slug: "post-utme/english", subjectCode: "ENG", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/mathematics", subjectCode: "MTH", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/physics", subjectCode: "PHY", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/chemistry", subjectCode: "CHM", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/biology", subjectCode: "BIO", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/economics", subjectCode: "ECO", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/government", subjectCode: "GOV", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/commerce", subjectCode: "COM", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/accounts-principles-of-accounts", subjectCode: "ACC", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/literature-in-english", subjectCode: "LIT", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/christian-religious-studies", subjectCode: "CRS", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/islamic-religious-studies", subjectCode: "IRS", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/agricultural-science", subjectCode: "AGR", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/geography", subjectCode: "GEO", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/history", subjectCode: "HIS", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/computer-studies", subjectCode: "CSC", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/general-paper", subjectCode: "ENG", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/aptitude-test", subjectCode: "MTH", defaultExamBody: "POST_UTME" },
  { slug: "post-utme/current-affairs", subjectCode: "GOV", defaultExamBody: "POST_UTME" },
];

const EXCLUDED_JUNIOR_EXAM_REGEX = /\b(?:BECE|NCEE|JSS|PRIMARY|COMMON\s+ENTRANCE)\b/i;

/**
 * Matches stems that reference a figure/diagram/graph/circuit/map so we ONLY hit
 * the detail page for the ~2-3% of SchoolNGR questions that actually have diagrams.
 */
export const SCHOOLNGR_DIAGRAM_TRIGGER_REGEX =
  /\b(?:diagram|figure|fig\.?|graph|chart|circuit|map|sketch|illustration|micrograph|histogram|waveform|spectrum|venn|bar\s+chart|pie\s+chart|table\s+above|table\s+below|vector\s+diagram)\b|\b(?:above|below)\s+(?:illustrates|shows|depicts|represents)\b|\blabelled\s+(?:I|II|III|IV|V|P|Q|R|S|X|Y|Z)\b/i;

const SITE_CHROME_IMG_REGEX = /(?:fav\.png|favicon|logo|banner|avatar|icon|whatsapp|facebook|twitter|ads?\.|spinner)/i;

/**
 * Extracts question-level diagram URLs from a SchoolNGR detail page HTML,
 * excluding explanation-only images (`.question-explanation-content img`) and site chrome.
 */
export function extractSchoolNgrDetailDiagramsFromHtml(html: string): string[] {
  const $ = cheerio.load(html);
  const explanationSrcs = new Set<string>();
  $(".question-explanation-content img[src], [class*='explanation'] img[src]").each((_, img) => {
    const s = ($(img).attr("src") ?? "").trim();
    if (s) explanationSrcs.add(s);
  });

  const urls: string[] = [];
  const seen = new Set<string>();

  // SchoolNGR places question diagrams directly under `.main > img`, `.noc > img`, or inside `.question-text img`
  $(".main > img[src], .noc > img[src], .question-block > img[src], .question-text img[src], .question-image img[src]").each(
    (_, img) => {
      const rawSrc = ($(img).attr("src") ?? $(img).attr("data-src") ?? "").trim();
      if (!rawSrc || rawSrc.startsWith("data:")) return;
      if (explanationSrcs.has(rawSrc)) return;
      if (SITE_CHROME_IMG_REGEX.test(rawSrc)) return;
      try {
        const abs = new URL(rawSrc, SCHOOLNGR_BASE).toString();
        if (!seen.has(abs)) {
          seen.add(abs);
          urls.push(abs);
        }
      } catch {
        // ignore invalid URL
      }
    }
  );

  // Fallback: any `/eattachments/` image inside `.main` outside explanation blocks
  if (urls.length === 0) {
    $(".main img[src*='/eattachments/']").each((_, img) => {
      const $im = $(img);
      if ($im.closest(".question-explanation-content, [class*='explanation']").length > 0) return;
      const rawSrc = ($im.attr("src") ?? "").trim();
      if (!rawSrc || explanationSrcs.has(rawSrc)) return;
      try {
        const abs = new URL(rawSrc, SCHOOLNGR_BASE).toString();
        if (!seen.has(abs)) {
          seen.add(abs);
          urls.push(abs);
        }
      } catch {
        // ignore
      }
    });
  }

  return urls;
}

export async function fetchSchoolNgrDetailDiagrams(detailUrl: string, ua: string): Promise<string[]> {
  try {
    const res = await fetch(detailUrl, {
      headers: {
        "User-Agent": ua,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-NG,en;q=0.9",
        Referer: `${SCHOOLNGR_BASE}/classroom`,
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return [];
    const html = await res.text();
    return extractSchoolNgrDetailDiagramsFromHtml(html);
  } catch {
    return [];
  }
}

export function parseSchoolNgrListingPage(
  html: string,
  slug: string,
  subjectCode: string,
  pageNum: number,
  defaultExamBody = "JAMB"
): { questions: RawHarvestedQuestion[]; rawBlockCount: number } {
  const $ = cheerio.load(html);
  const blocks = $(".question-block");
  const questions: RawHarvestedQuestion[] = [];

  blocks.each((idx, el) => {
    const $b = $(el);

    const yearTagText = $b.find(".question-year").text().trim();
    if (EXCLUDED_JUNIOR_EXAM_REGEX.test(yearTagText)) return;

    const { examBody, institutionCode } = normalizeExamBody(yearTagText || defaultExamBody);
    const yearMatch = yearTagText.match(/(19[789]\d|20[012]\d)/);
    const examYear = yearMatch ? Number.parseInt(yearMatch[1], 10) : 0;

    const titleText = $b.find(".question-title").text().trim();
    const numMatch = titleText.match(/(\d+)/);
    const questionNumber = numMatch ? Number.parseInt(numMatch[1], 10) : (pageNum - 1) * 5 + idx + 1;

    const viewHref = ($b.find("a.view-answer-btn").attr("href") ?? "").trim();
    const idMatch = viewHref.match(/\/(\d+)(?:[/?#]|$)/);
    const qId = idMatch ? idMatch[1] : `p${pageNum}_${idx}`;
    let detailUrl: string | undefined;
    if (viewHref) {
      try {
        detailUrl = new URL(viewHref, SCHOOLNGR_BASE).toString();
      } catch {
        detailUrl = undefined;
      }
    }

    const $qText = $b.find(".question-text").first();
    const imageUrls: string[] = [];
    $b.find("img[src], img[data-src]").each((_, img) => {
      const rawSrc = ($(img).attr("src") ?? $(img).attr("data-src") ?? "").trim();
      if (!rawSrc || rawSrc.startsWith("data:") || SITE_CHROME_IMG_REGEX.test(rawSrc)) return;
      try {
        const abs = new URL(rawSrc, SCHOOLNGR_BASE).toString();
        if (!imageUrls.includes(abs)) imageUrls.push(abs);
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
      sourceUrl: detailUrl,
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
  const maxPagesThisRun = options.maxPagesThisRun ?? 1800;
  const pagesPerSubjectSlice = options.pagesPerSubjectSlice ?? 120;
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 6));
  const deadlineEpochMs = options.deadlineEpochMs ?? Date.now() + 45 * 60 * 1000;
  const ua = USER_AGENT_POOL[Math.floor(Date.now() / 60_000) % USER_AGENT_POOL.length];

  const cursors = await loadCursors();
  const cursorMap = new Map(cursors.map((c) => [c.cursorKey, c]));

  let pagesCrawled = 0;
  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let diagramsResolved = 0;
  let hasMoreWork = false;
  let consecutiveNetErrors = 0;
  let rateLimited = false;

  // Sort active streams by lowest nextPage first so all subjects progress evenly
  const orderedStreams = [...SCHOOLNGR_STREAMS]
    .filter((s) => cursorMap.get(s.cursorKey ?? `schoolngr:${s.slug}`)?.status !== "completed")
    .sort((a, b) => {
      const pa = cursorMap.get(a.cursorKey ?? `schoolngr:${a.slug}`)?.nextPage ?? 1;
      const pb = cursorMap.get(b.cursorKey ?? `schoolngr:${b.slug}`)?.nextPage ?? 1;
      return pa - pb;
    });

  const detailLimit = pLimit(4);

  for (const stream of orderedStreams) {
    if (rateLimited || pagesCrawled >= maxPagesThisRun || Date.now() >= deadlineEpochMs) {
      hasMoreWork = true;
      break;
    }

    const cursorKey = stream.cursorKey ?? `schoolngr:${stream.slug}`;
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
          pageNum,
          stream.defaultExamBody ?? "JAMB"
        );
        if (rawBlockCount === 0) {
          streamExhausted = true;
          break;
        }
        sliceBatch.push(...questions);
      }

      nextPage += pagesAdvancedInWave;
      if (!streamExhausted && !rateLimited && slicePages < sliceLimit) {
        await new Promise((r) => setTimeout(r, 120));
      }
    }

    // Surgically fetch detail pages ONLY for questions that reference a diagram and lack an inline image
    const diagramCandidates = sliceBatch.filter(
      (q) =>
        q.sourceUrl &&
        (q.imageUrls?.length ?? 0) === 0 &&
        SCHOOLNGR_DIAGRAM_TRIGGER_REGEX.test(q.stemMd)
    );
    if (diagramCandidates.length > 0 && Date.now() < deadlineEpochMs) {
      await Promise.all(
        diagramCandidates.map((q) =>
          detailLimit(async () => {
            if (Date.now() >= deadlineEpochMs || !q.sourceUrl) return;
            const detailImgs = await fetchSchoolNgrDetailDiagrams(q.sourceUrl, ua);
            if (detailImgs.length > 0) {
              q.imageUrls = detailImgs;
              diagramsResolved += detailImgs.length;
            }
          })
        )
      );
    }

    if (sliceBatch.length > 0) {
      const stats = await ingestor.ingestBatch(sliceBatch);
      fetched += sliceBatch.length;
      totalHarvested += sliceBatch.length;
      newCanonical += stats.newCanonical;
      clonesLinked += stats.clonesLinked;
      keyConflicts += stats.keyConflicts;
      console.log(
        `[SchoolNGR] ${stream.slug} (${stream.subjectCode}) p.${nextPage - slicePages}..${nextPage - 1}: ${sliceBatch.length} Qs (+${stats.newCanonical} new, ${stats.clonesLinked} clones${diagramCandidates.length > 0 ? `, ${diagramsResolved} diagrams` : ""})`
      );
    }

    await upsertCursor({
      cursorKey,
      source: "schoolngr",
      subjectCode: stream.subjectCode,
      examBody: stream.defaultExamBody ?? "MULTI",
      nextPage,
      totalHarvested,
      status: streamExhausted ? "completed" : "active",
      updatedAt: new Date().toISOString(),
    });

    if (!streamExhausted) hasMoreWork = true;
  }

  return { pagesCrawled, fetched, newCanonical, clonesLinked, keyConflicts, diagramsResolved, hasMoreWork };
}
