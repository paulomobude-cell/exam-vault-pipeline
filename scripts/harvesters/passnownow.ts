import * as cheerio from "cheerio";
import { RawHarvestedQuestion } from "../lib/types.js";
import { fetchHtmlWithFallback, fetchJsonWithHeaders } from "../lib/http.js";
import { cleanHtmlFragmentToMd, normalizeExamBody, normalizeSubjectCode } from "../lib/normalize.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

/**
 * Passnownow (`https://passnownow.com`) Zero-Key Harvester:
 * Uses WordPress's public `/wp-json/wp/v2/posts` REST API (with HTML fallback) to harvest free
 * senior-secondary (SS1–SS3 / WAEC / JAMB) "Classwork Series and Exercises" assessment blocks
 * containing multiple-choice questions and answer keys at the bottom of posts.
 * (Paywalled member-only CBT endpoints are gracefully skipped without credentials.)
 */

interface WpPostJson {
  id: number;
  link: string;
  title?: { rendered?: string };
  content?: { rendered?: string };
}

/**
 * Parses both multi-line MCQ blocks (`1. Stem ... A. opt ... B. opt ... Answer: B`)
 * and Passnownow's inline parenthetical MCQs (`1. Stem (a) opt1 (b) opt2 (c) opt3 (d) opt4`).
 */
export function extractMcqsFromHtmlArticle(
  titleHtml: string,
  contentHtml: string,
  postUrl: string,
  sourcePrefix: string,
  defaultExamHint = "WAEC"
): RawHarvestedQuestion[] {
  const cleanTitle = cleanHtmlFragmentToMd(titleHtml);

  // Skip Junior Secondary (JSS1/JSS2/JSS3) notes so vault stays strictly JAMB / WAEC / NECO / Post-UTME
  if (/\bJSS\s*[123]\b|\bJSCE\b|\bBasic\s+[1-9]\b/i.test(cleanTitle)) {
    return [];
  }

  // Detect subject from title e.g. "Classwork Series and Exercises {Financial Accounting - SS2}: ..."
  const braceMatch = cleanTitle.match(/\{\s*([^}:–\-]+)/);
  const dashMatch = cleanTitle.match(/(?:Assessment|Practice\s+Test)\s*[–\-:]\s*([^(–\-]+)/i);
  const rawSubj = braceMatch ? braceMatch[1] : dashMatch ? dashMatch[1] : cleanTitle;
  const subjectCode = normalizeSubjectCode(rawSubj);
  const { examBody, institutionCode } = normalizeExamBody(`${cleanTitle} ${defaultExamHint}`);

  const $ = cheerio.load(contentHtml);
  const results: RawHarvestedQuestion[] = [];

  // Collect trailing answer key table if post lists answers at the bottom (e.g. "Answers: 1. B  2. C  3. A")
  const fullPlainText = cleanHtmlFragmentToMd(contentHtml);
  const answerMap = new Map<number, string>();
  const trailingAnsSection = fullPlainText.split(/\b(?:Answers?|Solutions?|Marking\s+Scheme)\s*[:\n]/i).pop() ?? "";
  if (trailingAnsSection.length < fullPlainText.length) {
    const pairRegex = /\b(\d{1,3})\s*[.):\-]\s*([A-Ea-e])\b/g;
    let pm: RegExpExecArray | null;
    while ((pm = pairRegex.exec(trailingAnsSection)) !== null) {
      answerMap.set(Number(pm[1]), pm[2].toUpperCase());
    }
  }

  // Strategy A: Structured `<ol><li>` items inside Test/Exercise/Assessment sections
  let qCounter = 0;
  $("ol li").each((_, li) => {
    const rawLi = cleanHtmlFragmentToMd($(li).html() ?? "");
    if (rawLi.length < 15) return;

    // Pattern A1: Inline `(a) ... (b) ... (c) ... (d) ...`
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

    // Pattern A2: Multiline `A. ... B. ... C. ... D. ...` inside list item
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

  // Strategy B: Numbered paragraphs (`1. ...` followed by `A. ... B. ... C. ... D. ...`) if `<ol>` wasn't used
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

export async function harvestPassnownow(
  ingestor: VaultIngestor,
  options: { maxPagesThisRun: number; deadlineEpochMs: number }
) {
  const cursorKey = "passnownow:wp-api:exercises";
  const cursors = await loadCursors();
  const existing = cursors.find((c) => c.cursorKey === cursorKey);
  if (existing?.status === "completed") {
    return { pagesCrawled: 0, fetched: 0, newCanonical: 0, clonesLinked: 0, keyConflicts: 0, hasMoreWork: false };
  }

  let pageNum = existing?.nextPage ?? 1;
  let cumulative = existing?.totalHarvested ?? 0;
  let pagesCrawled = 0;
  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let hasMoreWork = false;

  while (true) {
    if (pagesCrawled >= options.maxPagesThisRun || Date.now() >= options.deadlineEpochMs) {
      hasMoreWork = true;
      break;
    }

    const apiUrl = `https://passnownow.com/wp-json/wp/v2/posts?search=Exercises&per_page=25&page=${pageNum}&_fields=id,link,title,content`;
    console.log(`[Passnownow] Querying WP REST API page ${pageNum}...`);
    const { data, status } = await fetchJsonWithHeaders<WpPostJson[]>(apiUrl);

    if (status === 400 || status === 404 || (Array.isArray(data) && data.length === 0)) {
      await upsertCursor({
        cursorKey,
        source: "passnownow",
        subjectCode: "MULTI",
        examBody: "WAEC",
        nextPage: pageNum,
        totalHarvested: cumulative,
        status: "completed",
        updatedAt: new Date().toISOString(),
      });
      break;
    }

    if (!data) {
      // Fallback: try direct HTML search archive if WP-JSON endpoint is rate-limited/disabled
      const htmlRes = await fetchHtmlWithFallback(`https://passnownow.com/page/${pageNum}/?s=Classwork+Series+SS`);
      if (!htmlRes.html) {
        await upsertCursor({
          cursorKey,
          source: "passnownow",
          subjectCode: "MULTI",
          examBody: "WAEC",
          nextPage: pageNum,
          totalHarvested: cumulative,
          status: "blocked",
          updatedAt: new Date().toISOString(),
        });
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
          cursorKey,
          source: "passnownow",
          subjectCode: "MULTI",
          examBody: "WAEC",
          nextPage: pageNum,
          totalHarvested: cumulative,
          status: "completed",
          updatedAt: new Date().toISOString(),
        });
        break;
      }

      const pageBatch: RawHarvestedQuestion[] = [];
      for (const link of links) {
        const postHtml = await fetchHtmlWithFallback(link);
        if (!postHtml.html) continue;
        const $p = cheerio.load(postHtml.html);
        const title = $p("h1").first().html() ?? $p("title").text();
        const content = $p(".entry-content, .post-content, article").first().html() ?? "";
        pageBatch.push(...extractMcqsFromHtmlArticle(title, content, link, `passnownow:${link.slice(-28)}`, "WAEC"));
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
        cursorKey,
        source: "passnownow",
        subjectCode: "MULTI",
        examBody: "WAEC",
        nextPage: pageNum,
        totalHarvested: cumulative,
        status: "active",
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
        "WAEC"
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
      cursorKey,
      source: "passnownow",
      subjectCode: "MULTI",
      examBody: "WAEC",
      nextPage: pageNum,
      totalHarvested: cumulative,
      status: data.length < 25 ? "completed" : "active",
      updatedAt: new Date().toISOString(),
    });

    if (data.length < 25) break;
    await new Promise((r) => setTimeout(r, 600));
  }

  return { pagesCrawled, fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
