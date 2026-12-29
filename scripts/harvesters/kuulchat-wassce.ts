import * as cheerio from "cheerio";
import pLimit from "p-limit";
import { RawHarvestedQuestion } from "../lib/types.js";
import { USER_AGENT_POOL } from "../lib/http.js";
import { cleanHtmlFragmentToMd, normalizeSubjectCode } from "../lib/normalize.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

const KUULCHAT_WASSCE_INDEX = "https://kuulchat.com/wassce/";
const KUULCHAT_CURSOR_KEY = "kuulchat:wassce:v1";

function parseKuulchatPaperMeta(url: string): {
  paperSlug: string;
  subjectCode: string;
  examYear: number;
} | null {
  const m = url.match(/\/wassce\/questions\/([a-z0-9-]+)\/?$/i);
  if (!m) return null;
  const paperSlug = m[1].toLowerCase();
  const ym = paperSlug.match(/(\d{4})/);
  if (!ym) return null;
  const examYear = Number.parseInt(ym[1], 10);
  if (examYear < 1990 || examYear > 2030) return null;

  const rawSub = paperSlug
    .replace(/^(?:june|nov|november|may|aug|august|sept|september|wassce)[-_]*/i, "")
    .replace(/\d{4}[-_]*/g, "")
    .replace(/^[-_]+|[-_]+$/g, "");
  const subjectCode = normalizeSubjectCode(rawSub || "english");
  if (!subjectCode) return null;
  return { paperSlug, subjectCode, examYear };
}

export function extractKuulchatQuestionsFromHtml(
  html: string,
  pageUrl: string
): RawHarvestedQuestion[] {
  // Strictly respect paywall — never attempt to scrape premium-gated pages
  if (/Subscribe to Kuulchat Premium|KUULCHAT PREMIUM/i.test(html) && !html.includes("question-box")) {
    return [];
  }

  const meta = parseKuulchatPaperMeta(pageUrl);
  if (!meta) return [];

  const $ = cheerio.load(html);
  const results: RawHarvestedQuestion[] = [];

  $(".question-box").each((idx, el) => {
    const $box = $(el);
    // Find question number from preceding sibling .remain-inline
    const numText = $box.prev(".remain-inline").text().trim();
    const qNumMatch = numText.match(/(\d+)/);
    const questionNumber = qNumMatch ? Number.parseInt(qNumMatch[1], 10) : idx + 1;

    // Clone box and strip option divs + solution divs to isolate stem cleanly
    const $clone = $box.clone();
    $clone.find('[id*="answer"], [id*="solution"], [class*="solution"], [class*="explanation"]').remove();

    const imageUrls: string[] = [];
    const seenImgs = new Set<string>();
    const addImg = (src: string | undefined) => {
      if (!src) return;
      const trimmed = src.trim();
      if (!trimmed || trimmed.startsWith("data:")) return;
      // Only grab real question diagrams; exclude solution diagrams (_sol) and site ads/chrome
      if (/_sol\b|\/ads\/|\/images\/|facebook\.com|playstore|appstore|logo/i.test(trimmed)) return;
      const abs = /^https?:\/\//i.test(trimmed)
        ? trimmed
        : new URL(trimmed, "https://kuulchat.com").toString();
      if (!seenImgs.has(abs)) {
        seenImgs.add(abs);
        imageUrls.push(abs);
      }
    };

    // Extract options via radio inputs inside this question box
    const options: Array<{ key: string; textMd: string }> = [];
    const seenKeys = new Set<string>();
    $box.find('input[type="radio"]').each((_, inp) => {
      const $inp = $(inp);
      const val = ($inp.attr("value") ?? "").trim().toUpperCase();
      if (!/^[A-E]$/.test(val) || seenKeys.has(val)) return;
      const $row = $inp.closest("div").parent();
      const $textCol = $row.children("div").eq(1);
      if ($textCol.length === 0) return;
      $textCol.find("img").each((__, img) => addImg($(img).attr("src")));
      const textMd = cleanHtmlFragmentToMd($textCol.html() ?? "");
      if (textMd) {
        seenKeys.add(val);
        options.push({ key: val, textMd });
      }
    });

    if (options.length < 2) return;

    // Remove option rows from clone before extracting stem text & stem images
    $clone.find('input[type="radio"]').each((_, inp) => {
      $(inp).closest("div").parent().remove();
    });
    $clone.find("img").each((_, img) => addImg($(img).attr("src")));

    const stemMd = cleanHtmlFragmentToMd($clone.html() ?? "");
    if (stemMd.length < 6) return;

    results.push({
      sourceId: `kuulchat:wassce:${meta.paperSlug}:q${questionNumber}`,
      sourceUrl: pageUrl,
      examBody: "WAEC",
      examVariant: "WASSCE_GH",
      examYear: meta.examYear,
      questionNumber,
      subjectCode: meta.subjectCode,
      paperType: "OBJ",
      stemMd,
      options,
      answerKey: null,
      explanationMd: null,
      imageUrls,
    });
  });

  return results;
}

async function discoverKuulchatPaperUrls(): Promise<string[]> {
  const res = await fetch(KUULCHAT_WASSCE_INDEX, {
    headers: { "User-Agent": USER_AGENT_POOL[0] },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) return [];
  const html = await res.text();
  const urls = new Set<string>();
  for (const m of html.matchAll(/href=["'](https?:\/\/kuulchat\.com\/wassce\/questions\/[a-z0-9-]+\/?)["']/gi)) {
    const u = (m[1] ?? "").trim();
    if (parseKuulchatPaperMeta(u)) urls.add(u);
  }
  return Array.from(urls).sort();
}

export async function harvestKuulchatWassce(
  ingestor: VaultIngestor,
  options: {
    maxPapersThisRun?: number;
    concurrency?: number;
    deadlineEpochMs: number;
  }
) {
  const maxPapersThisRun = options.maxPapersThisRun ?? 80;
  const concurrency = options.concurrency ?? 3;
  const cursors = await loadCursors();
  const existing = cursors.find((c) => c.cursorKey === KUULCHAT_CURSOR_KEY);

  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let hasMoreWork = false;

  if (existing?.status === "completed") {
    return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
  }

  let paperUrls: string[] = [];
  try {
    paperUrls = await discoverKuulchatPaperUrls();
  } catch (err) {
    console.warn("[Kuulchat] Index fetch failed:", err);
    return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork: false };
  }

  if (paperUrls.length === 0) {
    return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork: false };
  }

  const startIdx = Math.max(0, (existing?.nextPage ?? 1) - 1);
  let cumulative = existing?.totalHarvested ?? 0;
  const endIdx = Math.min(paperUrls.length, startIdx + maxPapersThisRun);
  const limit = pLimit(concurrency);

  const chunkSize = 8;
  for (let i = startIdx; i < endIdx; i += chunkSize) {
    if (Date.now() >= options.deadlineEpochMs) {
      hasMoreWork = true;
      break;
    }

    const slice = paperUrls.slice(i, Math.min(endIdx, i + chunkSize));
    const batchItems: RawHarvestedQuestion[] = [];

    const fetchedPages = await Promise.all(
      slice.map((url, idx) =>
        limit(async () => {
          if (idx > 0) await new Promise((r) => setTimeout(r, 300));
          try {
            const res = await fetch(url, {
              headers: { "User-Agent": USER_AGENT_POOL[(i + idx) % USER_AGENT_POOL.length] },
              signal: AbortSignal.timeout(20_000),
            });
            if (!res.ok) return [];
            const html = await res.text();
            return extractKuulchatQuestionsFromHtml(html, url);
          } catch {
            return [];
          }
        })
      )
    );

    for (const qs of fetchedPages) batchItems.push(...qs);

    if (batchItems.length > 0) {
      const stats = await ingestor.ingestBatch(batchItems);
      fetched += batchItems.length;
      cumulative += batchItems.length;
      newCanonical += stats.newCanonical;
      clonesLinked += stats.clonesLinked;
      keyConflicts += stats.keyConflicts;
      console.log(
        `[Kuulchat] Papers ${i + 1}..${i + slice.length}/${paperUrls.length}: ${batchItems.length} Qs (+${stats.newCanonical} new, ${stats.clonesLinked} clones)`
      );
    }

    const nextIdx = i + slice.length;
    const completed = nextIdx >= paperUrls.length;
    await upsertCursor({
      cursorKey: KUULCHAT_CURSOR_KEY,
      source: "kuulchat-wassce",
      subjectCode: "MULTI",
      examBody: "WAEC",
      nextPage: nextIdx + 1,
      totalHarvested: cumulative,
      status: completed ? "completed" : "active",
      updatedAt: new Date().toISOString(),
    });

    if (completed) break;
  }

  if (endIdx < paperUrls.length) hasMoreWork = true;
  return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
