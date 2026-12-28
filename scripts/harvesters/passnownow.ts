import * as cheerio from "cheerio";
import { RawHarvestedQuestion } from "../lib/types.js";
import { fetchHtmlWithFallback, fetchJsonWithHeaders, isHostCircuitOpen } from "../lib/http.js";
import { cleanHtmlFragmentToMd, normalizeExamBody, normalizeSubjectCode } from "../lib/normalize.js";
import { loadCursors, recordCursorBlock, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

interface WpPostJson {
  id: number;
  link: string;
  title?: { rendered?: string };
  content?: { rendered?: string };
}

const JSS_EXCLUSION_REGEX =
  /\b(?:JSS|JS\s*[123]|JSCE|BECE|Junior\s+Secondary|Basic\s+[1-9]|Basic\s+Science|Basic\s+Technology|Business\s+Studies|Home\s+Economics|Social\s+Studies|Primary\s+[1-6])\b/i;

export function extractMcqsFromHtmlArticle(
  titleHtml: string,
  contentHtml: string,
  postUrl: string,
  sourcePrefix: string,
  defaultExamHint = "WAEC"
): RawHarvestedQuestion[] {
  const cleanTitle = cleanHtmlFragmentToMd(titleHtml);

  if (JSS_EXCLUSION_REGEX.test(cleanTitle) || JSS_EXCLUSION_REGEX.test(postUrl)) {
    return [];
  }

  const braceMatch = cleanTitle.match(/\{\s*([^}:–\-]+)/);
  const dashMatch = cleanTitle.match(/(?:Assessment|Practice\s+Test|Questions)\s*[–\-:]\s*([^(–\-]+)/i);
  const rawSubj = braceMatch ? braceMatch[1] : dashMatch ? dashMatch[1] : cleanTitle;
  const subjectCode = normalizeSubjectCode(rawSubj);
  if (!subjectCode) return [];

  const { examBody, institutionCode } = normalizeExamBody(`${cleanTitle} ${defaultExamHint}`);

  const $ = cheerio.load(contentHtml);
  $("a[href*='classwork-support'], .sharedaddy, .jp-relatedposts").remove();

  const results: RawHarvestedQuestion[] = [];
  const fullPlainText = cleanHtmlFragmentToMd($.html());
  const answerMap = new Map<number, string>();
  const trailingAnsSection = fullPlainText.split(/\b(?:Answers?|Solutions?|Marking\s+Scheme)\s*[:\n]/i).pop() ?? "";
  if (trailingAnsSection.length < fullPlainText.length) {
    const pairRegex = /\b(\d{1,3})\s*[.):\-]\s*([A-Ea-e])\b/g;
    let pm: RegExpExecArray | null;
    while ((pm = pairRegex.exec(trailingAnsSection)) !== null) {
      answerMap.set(Number(pm[1]), pm[2].toUpperCase());
    }
  }

  let qCounter = 0;
  $("ol li").each((_, li) => {
    const rawLi = cleanHtmlFragmentToMd($(li).html() ?? "");
    if (rawLi.length < 15) return;

    const inlineSplit = rawLi.split(/\s*\(([a-eA-E])\)\s+/);
    if (inlineSplit.length >= 7) {
      qCounter++;
      const stemMd = inlineSplit[0].replace(/^\d+[.)\s]+/, "").trim();
      const options: Array<{ key: string; textMd: string }> = [];
      for (let i = 1; i < inlineSplit.length - 1; i += 2) {
        const k = inlineSplit[i].toUpperCase();
        const val = inlineSplit[i + 1]
          .replace(/\s*(?:Answer|Correct\s+Option)\s*[:\-]\s*[A-Ea-e][\s\S]*$/i, "")
          .trim();
        if (val) options.push({ key: k, textMd: val });
      }
      const inlineAns = rawLi.match(/(?:Answer|Correct\s+Option)\s*[:\-]\s*\(?([A-Ea-e])\)?/i);
      const answerKey = inlineAns ? inlineAns[1].toUpperCase() : (answerMap.get(qCounter) ?? null);

      if (stemMd.length >= 6 && options.length >= 3) {
        results.push({
          sourceId: `${sourcePrefix}:q${qCounter}`,
          sourceUrl: postUrl,
          examBody,
          institutionCode,
          examYear: 0,
          questionNumber: qCounter,
          subjectCode,
          paperType: "OBJ",
          stemMd,
          options,
          answerKey,
          explanationMd: null,
        });
        return;
      }
    }

    const multiSplit = rawLi.split(/(?:^|\n|\s)(?:([A-E]))[.)]\s+/);
    if (multiSplit.length >= 9) {
      qCounter++;
      const stemMd = multiSplit[0].replace(/^\d+[.)\s]+/, "").trim();
      const options: Array<{ key: string; textMd: string }> = [];
      for (let i = 1; i < multiSplit.length - 1; i += 2) {
        const k = multiSplit[i].toUpperCase();
        const val = multiSplit[i + 1]
          .replace(/\s*(?:A\s+B\s+C\s+D(?:\s+E)?\s+None)[\s\S]*$/i, "")
          .replace(/\s*(?:Answer|Correct\s+(?:Option|Answer)|Explanation)\s*[:\-][\s\S]*$/i, "")
          .trim();
        if (val && options.length < 5) options.push({ key: k, textMd: val });
      }

      const inlineAns = rawLi.match(/(?:Answer|Correct\s+(?:Option|Answer))\s*[:\-]\s*\(?([A-Ea-e])\)?/i);
      const expMatch = rawLi.match(/Explanation\s*[:\-]\s*([\s\S]+)$/i);
      const answerKey = inlineAns ? inlineAns[1].toUpperCase() : (answerMap.get(qCounter) ?? null);

      if (stemMd.length >= 6 && options.length >= 3) {
        results.push({
          sourceId: `${sourcePrefix}:q${qCounter}`,
          sourceUrl: postUrl,
          examBody,
          institutionCode,
          examYear: 0,
          questionNumber: qCounter,
          subjectCode,
          paperType: "OBJ",
          stemMd,
          options,
          answerKey,
          explanationMd: expMatch ? expMatch[1].trim() : null,
        });
      }
    }
  });

  if (results.length === 0) {
    const blocks = fullPlainText.split(/\n(?=\d{1,3}[.)]\s+)/);
    for (const blk of blocks) {
      const numMatch = blk.match(/^(\d{1,3})[.)]\s+([\s\S]+)$/);
      if (!numMatch) continue;
      const qNum = Number(numMatch[1]);
      const body = numMatch[2];

      const optParts = body.split(/(?:\n|\s)(?:([A-E])|\(([a-e])\))[.)]?\s+/);
      if (optParts.length < 7) continue;

      const stemMd = optParts[0].trim();
      const options: Array<{ key: string; textMd: string }> = [];
      for (let i = 1; i < optParts.length - 2; i += 3) {
        const key = (optParts[i] || optParts[i + 1] || "").toUpperCase();
        const rawVal = optParts[i + 2] ?? "";
        const val = rawVal
          .replace(/\s*(?:Answer|Correct\s+(?:Option|Answer)|Explanation)\s*[:\-][\s\S]*$/i, "")
          .trim();
        if (/^[A-E]$/.test(key) && val && options.length < 5) {
          options.push({ key, textMd: val });
        }
      }

      if (stemMd.length >= 6 && options.length >= 3) {
        const inlineAns = body.match(/(?:Answer|Correct\s+(?:Option|Answer))\s*[:\-]\s*\(?([A-Ea-e])\)?/i);
        const expMatch = body.match(/Explanation\s*[:\-]\s*([\s\S]+)$/i);
        results.push({
          sourceId: `${sourcePrefix}:p${qNum}`,
          sourceUrl: postUrl,
          examBody,
          institutionCode,
          examYear: 0,
          questionNumber: qNum,
          subjectCode,
          paperType: "OBJ",
          stemMd,
          options,
          answerKey: inlineAns ? inlineAns[1].toUpperCase() : (answerMap.get(qNum) ?? null),
          explanationMd: expMatch ? expMatch[1].trim() : null,
        });
      }
    }
  }

  return results;
}

const PASSNOWNOW_STREAMS = [
  { cursorKey: "passnownow:wp-api:exercises", query: "Exercises", examHint: "WAEC" },
  { cursorKey: "passnownow:wp-api:ss3", query: "Exercises SS3", examHint: "WAEC" },
  { cursorKey: "passnownow:wp-api:ss2", query: "Exercises SS2", examHint: "WAEC" },
  { cursorKey: "passnownow:wp-api:ss1", query: "Exercises SS1", examHint: "WAEC" },
];

export async function harvestPassnownow(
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

  outer: for (const stream of PASSNOWNOW_STREAMS) {
    if (isHostCircuitOpen("https://passnownow.com")) break outer;

    const existing = cursorMap.get(stream.cursorKey);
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

      const apiUrl = `https://passnownow.com/wp-json/wp/v2/posts?search=${encodeURIComponent(stream.query)}&per_page=25&page=${pageNum}&_fields=id,link,title,content`;
      console.log(`[Passnownow] Querying '${stream.query}' page ${pageNum}...`);
      const { data, status, blocked } = await fetchJsonWithHeaders<WpPostJson[]>(apiUrl, {}, "passnownow");

      if (status === 400 || status === 404 || (Array.isArray(data) && data.length === 0)) {
        await upsertCursor({
          cursorKey: stream.cursorKey,
          source: "passnownow",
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

      if (blocked || !data) {
        const htmlRes = await fetchHtmlWithFallback(
          `https://passnownow.com/page/${pageNum}/?s=${encodeURIComponent(stream.query)}`,
          { adapterName: "passnownow" }
        );
        if (!htmlRes.html) {
          if (htmlRes.status === 404) {
            await upsertCursor({
              cursorKey: stream.cursorKey,
              source: "passnownow",
              subjectCode: "MULTI",
              examBody: stream.examHint,
              nextPage: pageNum,
              totalHarvested: cumulative,
              status: "completed",
              consecutiveBlocks: 0,
              nextRetryAfter: null,
              updatedAt: new Date().toISOString(),
            });
          } else {
            await recordCursorBlock(
              {
                cursorKey: stream.cursorKey,
                source: "passnownow",
                subjectCode: "MULTI",
                examBody: stream.examHint,
                nextPage: pageNum,
                totalHarvested: cumulative,
              },
              existing
            );
          }
          break;
        }
        const $ = cheerio.load(htmlRes.html);
        const links: string[] = [];
        $("article a, h2 a, h3 a").each((_, a) => {
          const href = $(a).attr("href") ?? "";
          if (href.includes("passnownow.com/classwork-series") && !links.includes(href)) links.push(href);
        });

        if (links.length === 0) {
          await upsertCursor({
            cursorKey: stream.cursorKey,
            source: "passnownow",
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

        const pageBatch: RawHarvestedQuestion[] = [];
        for (const link of links) {
          const postHtml = await fetchHtmlWithFallback(link, { adapterName: "passnownow" });
          if (!postHtml.html) continue;
          const $p = cheerio.load(postHtml.html);
          const title = $p("h1").first().html() ?? $p("title").text();
          const content = $p(".entry-content, .post-content, article").first().html() ?? "";
          pageBatch.push(
            ...extractMcqsFromHtmlArticle(title, content, link, `passnownow:${link.slice(-28)}`, stream.examHint)
          );
        }

        const stats = await ingestor.ingestBatch(pageBatch);
        pagesCrawled++;
        fetched += pageBatch.length;
        cumulative += pageBatch.length;
        newCanonical += stats.newCanonical;
        clonesLinked += stats.clonesLinked;
        keyConflicts += stats.keyConflicts;
        pageNum++;

        await upsertCursor({
          cursorKey: stream.cursorKey,
          source: "passnownow",
          subjectCode: "MULTI",
          examBody: stream.examHint,
          nextPage: pageNum,
          totalHarvested: cumulative,
          status: "active",
          consecutiveBlocks: 0,
          nextRetryAfter: null,
          updatedAt: new Date().toISOString(),
        });
        continue;
      }

      const batch: RawHarvestedQuestion[] = [];
      for (const post of data) {
        const qs = extractMcqsFromHtmlArticle(
          post.title?.rendered ?? "",
          post.content?.rendered ?? "",
          post.link,
          `passnownow:${post.id}`,
          stream.examHint
        );
        batch.push(...qs);
      }

      const stats = await ingestor.ingestBatch(batch);
      pagesCrawled++;
      fetched += batch.length;
      cumulative += batch.length;
      newCanonical += stats.newCanonical;
      clonesLinked += stats.clonesLinked;
      keyConflicts += stats.keyConflicts;
      pageNum++;

      await upsertCursor({
        cursorKey: stream.cursorKey,
        source: "passnownow",
        subjectCode: "MULTI",
        examBody: stream.examHint,
        nextPage: pageNum,
        totalHarvested: cumulative,
        status: data.length < 25 ? "completed" : "active",
        consecutiveBlocks: 0,
        nextRetryAfter: null,
        updatedAt: new Date().toISOString(),
      });

      if (data.length < 25) break;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  return { pagesCrawled, fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
