import * as cheerio from "cheerio";
import { RawHarvestedQuestion } from "../lib/types.js";
import { fetchHtmlWithFallback, isHostCircuitOpen, recordHostOutcome } from "../lib/http.js";
import { cleanHtmlFragmentToMd, normalizeExamBody, normalizeSubjectCode } from "../lib/normalize.js";
import { extractMcqsFromHtmlArticle } from "./passnownow.js";
import { loadCursors, recordCursorBlock, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

const ASSURE_CATEGORY_STREAMS = [
  {
    key: "assure:wassce",
    baseUrl: "https://www.assure.ng/category/wassce-practice-test/",
    examHint: "WAEC",
  },
  {
    key: "assure:neco",
    baseUrl: "https://www.assure.ng/category/neco-practice-test/",
    examHint: "NECO",
  },
  {
    key: "assure:jamb",
    baseUrl: "https://www.assure.ng/category/jamb-cbt-practice-test/",
    examHint: "JAMB",
  },
];

function extractQsmQuestionsFromAssureHtml(
  titleText: string,
  html: string,
  postUrl: string,
  examHint: string
): RawHarvestedQuestion[] {
  const dashSubj = titleText.match(/(?:Assessment|Practice\s+Test)\s*[–\-:]\s*([^(–\-]+)/i);
  const subjectCode = normalizeSubjectCode(dashSubj ? dashSubj[1] : titleText);
  if (!subjectCode) return [];

  const { examBody, institutionCode } = normalizeExamBody(`${titleText} ${examHint}`);
  const $ = cheerio.load(html);

  const out: RawHarvestedQuestion[] = [];
  const slugId = postUrl.replace(/\/+$/, "").split("/").pop() ?? "post";

  $(".quiz_section, .qmn_question_wrapper").each((idx, sec) => {
    const $sec = $(sec);
    const stemEl = $sec.find(".mlw_qmn_question, .qmn_question_text").first();
    const rawStem = cleanHtmlFragmentToMd(stemEl.length > 0 ? stemEl.html() ?? "" : "");
    const stemMd = rawStem.replace(/^\d{1,3}[.)]\s*/, "").trim();
    if (stemMd.length < 6 || /\*{2,}\s*incomplete\b/i.test(stemMd)) return;

    const options: Array<{ key: string; textMd: string }> = [];
    const letters = ["A", "B", "C", "D", "E"];
    $sec.find(".qmn_mc_answer_wrap, .qsm-input-label, label").each((i, lbl) => {
      if (options.length >= 5) return;
      const txt = cleanHtmlFragmentToMd($(lbl).html() ?? "")
        .replace(/^[A-Ea-e][.)]\s*/, "")
        .trim();
      if (txt) {
        options.push({ key: letters[options.length] ?? letters[i], textMd: txt });
      }
    });

    const imgs: string[] = [];
    $sec.find("img").each((_, img) => {
      const src = $(img).attr("src");
      if (src && src.startsWith("http") && !/logo|avatar|icon/i.test(src)) imgs.push(src);
    });

    if (options.length >= 3) {
      out.push({
        sourceId: `assure:${slugId}:q${idx + 1}`,
        sourceUrl: postUrl,
        examBody,
        institutionCode,
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode,
        paperType: "OBJ",
        stemMd,
        options,
        answerKey: null,
        explanationMd: null,
        imageUrls: imgs,
      });
    }
  });

  if (out.length > 0) return out;

  const articleHtml = $(".entry-content, .post-content, article").first().html() ?? html;
  return extractMcqsFromHtmlArticle(titleText, articleHtml, postUrl, `assure:${slugId}`, examHint);
}

export async function harvestAssurePortal(
  ingestor: VaultIngestor,
  options: { maxPagesThisRun: number; deadlineEpochMs: number }
) {
  const cursors = await loadCursors();
  const cursorMap = new Map(cursors.map((c) => [c.cursorKey, c]));

  let pagesCrawled = 0;
  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let hasMoreWork = false;

  outer: for (const stream of ASSURE_CATEGORY_STREAMS) {
    const existing = cursorMap.get(stream.key);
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

      const catUrl = pageNum === 1 ? stream.baseUrl : `${stream.baseUrl}page/${pageNum}/`;
      if (isHostCircuitOpen(catUrl)) break outer;

      console.log(`[Assure.ng] Crawling category ${catUrl}...`);
      const listRes = await fetchHtmlWithFallback(catUrl, { adapterName: "assure" });

      if (listRes.status === 404) {
        await upsertCursor({
          cursorKey: stream.key,
          source: "assure",
          subjectCode: "MULTI",
          examBody: stream.examHint,
          nextPage: pageNum,
          totalHarvested: cumulative,
          status: "completed",
          consecutiveBlocks: 0,
          nextRetryAfter: null,
          updatedAt: new Date().toISOString(),
        });
        break;
      }

      if (listRes.blocked || !listRes.html) {
        await recordCursorBlock(
          {
            cursorKey: stream.key,
            source: "assure",
            subjectCode: "MULTI",
            examBody: stream.examHint,
            nextPage: pageNum,
            totalHarvested: cumulative,
          },
          existing
        );
        if (listRes.circuitOpen || isHostCircuitOpen(catUrl)) break outer;
        break;
      }

      const $ = cheerio.load(listRes.html);
      const postLinks: string[] = [];
      $("article a, h2 a, h3 a, .entry-title a").each((_, a) => {
        const href = ($(a).attr("href") ?? "").trim();
        if (
          /^https:\/\/(?:www\.)?assure\.ng\//i.test(href) &&
          !/\/category\/|\/tag\/|\/page\/|\/author\/|#/i.test(href) &&
          /questions|assessment|practice-test/i.test(href) &&
          !postLinks.includes(href)
        ) {
          postLinks.push(href);
        }
      });

      if (postLinks.length === 0) {
        if (pageNum === 1 && cumulative === 0) {
          console.warn(
            `[Assure.ng] 0 assessment links found on page 1 of ${stream.key} — treating as soft block instead of completed.`
          );
          recordHostOutcome(catUrl, true);
          await recordCursorBlock(
            {
              cursorKey: stream.key,
              source: "assure",
              subjectCode: "MULTI",
              examBody: stream.examHint,
              nextPage: pageNum,
              totalHarvested: cumulative,
            },
            existing
          );
          break;
        }

        await upsertCursor({
          cursorKey: stream.key,
          source: "assure",
          subjectCode: "MULTI",
          examBody: stream.examHint,
          nextPage: pageNum,
          totalHarvested: cumulative,
          status: "completed",
          consecutiveBlocks: 0,
          nextRetryAfter: null,
          updatedAt: new Date().toISOString(),
        });
        break;
      }

      const batch: RawHarvestedQuestion[] = [];
      for (const link of postLinks) {
        if (isHostCircuitOpen(link) || Date.now() >= options.deadlineEpochMs) break;
        const postRes = await fetchHtmlWithFallback(link, { adapterName: "assure" });
        if (!postRes.html) continue;
        const $p = cheerio.load(postRes.html);
        const title = ($p("h1").first().text() || $p("title").text()).trim();
        batch.push(...extractQsmQuestionsFromAssureHtml(title, postRes.html, link, stream.examHint));
      }

      const stats = await ingestor.ingestBatch(batch);
      pagesCrawled++;
      fetched += batch.length;
      cumulative += batch.length;
      newCanonical += stats.newCanonical;
      clonesLinked += stats.clonesLinked;
      keyConflicts += stats.keyConflicts;

      const hasNext =
        $(`a[href*="/page/${pageNum + 1}/"]`).length > 0 || $("a.next, .nav-previous a").length > 0;
      pageNum++;

      await upsertCursor({
        cursorKey: stream.key,
        source: "assure",
        subjectCode: "MULTI",
        examBody: stream.examHint,
        nextPage: pageNum,
        totalHarvested: cumulative,
        status: hasNext ? "active" : "completed",
        consecutiveBlocks: 0,
        nextRetryAfter: null,
        updatedAt: new Date().toISOString(),
      });

      if (!hasNext) break;
    }
  }

  return { pagesCrawled, fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
