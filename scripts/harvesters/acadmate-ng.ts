import * as cheerio from "cheerio";
import pLimit from "p-limit";
import { RawHarvestedQuestion } from "../lib/types.js";
import { USER_AGENT_POOL } from "../lib/http.js";
import { cleanHtmlFragmentToMd, normalizeExamBody, normalizeSubjectCode } from "../lib/normalize.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

const ACADMATE_SITEMAP_URL = "https://acadmate.com.ng/sitemap.xml";
const ACADMATE_CURSOR_KEY = "acadmate:papers:v1";

function parseAcadmateUrlMeta(url: string): {
  examRaw: string;
  subjectSlug: string;
  subjectCode: string;
  examYear: number;
  pageNum: number;
} | null {
  const m = url.match(/\/past-questions\/(jamb|waec|neco)\/([a-z0-9-]+)\/(\d{4})(?:\/(\d+))?\/?$/i);
  if (!m) return null;
  const examRaw = m[1].toLowerCase();
  const subjectSlug = m[2].toLowerCase();
  const examYear = Number.parseInt(m[3], 10);
  const pageNum = m[4] ? Number.parseInt(m[4], 10) : 1;
  if (examYear < 1975 || examYear > 2030) return null;
  const subjectCode = normalizeSubjectCode(subjectSlug);
  if (!subjectCode) return null;
  return { examRaw, subjectSlug, subjectCode, examYear, pageNum };
}

export function extractAcadmateQuestionsFromHtml(
  html: string,
  pageUrl: string
): RawHarvestedQuestion[] {
  const meta = parseAcadmateUrlMeta(pageUrl);
  if (!meta) return [];

  const $ = cheerio.load(html);
  // Replace KaTeX blocks with clean TeX source before parsing stems/options
  $(".katex").each((_, kEl) => {
    const tex = $(kEl).find('annotation[encoding="application/x-tex"]').first().text().trim();
    if (tex) $(kEl).replaceWith(`$${tex}$`);
  });

  const { examBody } = normalizeExamBody(meta.examRaw);
  const results: RawHarvestedQuestion[] = [];

  $('ol[aria-label="Options"]').each((idx, olEl) => {
    const $ol = $(olEl);
    const $card = $ol.parent();

    const imageUrls: string[] = [];
    const seenImgs = new Set<string>();
    const addImg = (src: string | undefined) => {
      if (!src) return;
      const trimmed = src.trim();
      if (!trimmed || trimmed.startsWith("data:") || /\/brand\/|logo|icon|avatar/i.test(trimmed)) return;
      const abs = /^https?:\/\//i.test(trimmed)
        ? trimmed
        : new URL(trimmed, "https://acadmate.com.ng").toString();
      if (!seenImgs.has(abs)) {
        seenImgs.add(abs);
        imageUrls.push(abs);
      }
    };

    // Diagram images directly in card (e.g. Cloudinary)
    $card.children("img").each((_, img) => addImg($(img).attr("src")));

    // Extract stem from preceding sibling divs (before the options <ol>)
    const stemParts: string[] = [];
    let questionNumber = (meta.pageNum - 1) * 20 + idx + 1;
    $ol.prevAll("div").each((_, d) => {
      const $d = $(d);
      $d.find("img").each((__, img) => addImg($(img).attr("src")));
      const txt = cleanHtmlFragmentToMd($d.html() ?? "");
      if (txt) stemParts.unshift(txt);
    });

    let stemMd = stemParts.join("\n\n").trim();
    const numPrefix = stemMd.match(/^(\d+)\s*\.\s+([\s\S]+)$/);
    if (numPrefix) {
      questionNumber = Number.parseInt(numPrefix[1], 10);
      stemMd = numPrefix[2].trim();
    }
    if (stemMd.length < 6) return;

    const options: Array<{ key: string; textMd: string }> = [];
    const seenKeys = new Set<string>();
    let answerKey: string | null = null;

    $ol.children("li").each((_, li) => {
      const $li = $(li);
      const $btn = $li.find("button").first();
      const $spans = $btn.children("span");
      if ($spans.length < 2) return;
      const keyMatch = $spans.eq(0).text().trim().match(/^([A-Ea-e])/);
      if (!keyMatch) return;
      const key = keyMatch[1].toUpperCase();
      if (seenKeys.has(key)) return;
      $spans.eq(1).find("img").each((__, img) => addImg($(img).attr("src")));
      const textMd = cleanHtmlFragmentToMd($spans.eq(1).html() ?? "");
      if (textMd) {
        seenKeys.add(key);
        options.push({ key, textMd });
        // Acadmate highlights the correct option class when revealed via emerald styling!
        const liClass = $li.attr("class") ?? "";
        if (liClass.includes("border-emerald-500") || liClass.includes("bg-emerald-50")) {
          answerKey = key;
        }
      }
    });

    if (options.length < 2) return;

    results.push({
      sourceId: `acadmate:${meta.examRaw}:${meta.subjectSlug}:${meta.examYear}:p${meta.pageNum}:q${questionNumber}`,
      sourceUrl: pageUrl,
      examBody,
      examYear: meta.examYear,
      questionNumber,
      subjectCode: meta.subjectCode,
      paperType: "OBJ",
      stemMd,
      options,
      answerKey,
      explanationMd: null,
      imageUrls,
    });
  });

  return results;
}

async function discoverAcadmateUrls(): Promise<string[]> {
  const res = await fetch(ACADMATE_SITEMAP_URL, {
    headers: { "User-Agent": USER_AGENT_POOL[0] },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) return [];
  const xml = await res.text();
  const urls = new Set<string>();
  for (const m of xml.matchAll(/<loc>([^<]+)<\/loc>/gi)) {
    const u = (m[1] ?? "").trim();
    if (parseAcadmateUrlMeta(u)) urls.add(u);
  }
  return Array.from(urls).sort();
}

export async function harvestAcadmateNg(
  ingestor: VaultIngestor,
  options: {
    maxPagesThisRun?: number;
    concurrency?: number;
    deadlineEpochMs: number;
  }
) {
  const maxPagesThisRun = options.maxPagesThisRun ?? 180;
  const concurrency = options.concurrency ?? 4;
  const cursors = await loadCursors();
  const existing = cursors.find((c) => c.cursorKey === ACADMATE_CURSOR_KEY);

  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let hasMoreWork = false;

  if (existing?.status === "completed") {
    return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
  }

  let pageUrls: string[] = [];
  try {
    pageUrls = await discoverAcadmateUrls();
  } catch (err) {
    console.warn("[Acadmate] Sitemap fetch failed:", err);
    return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork: false };
  }

  if (pageUrls.length === 0) {
    return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork: false };
  }

  const startIdx = Math.max(0, (existing?.nextPage ?? 1) - 1);
  let cumulative = existing?.totalHarvested ?? 0;
  const endIdx = Math.min(pageUrls.length, startIdx + maxPagesThisRun);
  const limit = pLimit(concurrency);

  const chunkSize = 12;
  for (let i = startIdx; i < endIdx; i += chunkSize) {
    if (Date.now() >= options.deadlineEpochMs) {
      hasMoreWork = true;
      break;
    }

    const slice = pageUrls.slice(i, Math.min(endIdx, i + chunkSize));
    const batchItems: RawHarvestedQuestion[] = [];

    const fetchedPages = await Promise.all(
      slice.map((url, idx) =>
        limit(async () => {
          if (idx > 0) await new Promise((r) => setTimeout(r, 200));
          try {
            const res = await fetch(url, {
              headers: { "User-Agent": USER_AGENT_POOL[(i + idx) % USER_AGENT_POOL.length] },
              signal: AbortSignal.timeout(18_000),
            });
            if (!res.ok) return [];
            const html = await res.text();
            return extractAcadmateQuestionsFromHtml(html, url);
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
        `[Acadmate] Pages ${i + 1}..${i + slice.length}/${pageUrls.length}: ${batchItems.length} Qs (+${stats.newCanonical} new, ${stats.clonesLinked} clones)`
      );
    }

    const nextIdx = i + slice.length;
    const completed = nextIdx >= pageUrls.length;
    await upsertCursor({
      cursorKey: ACADMATE_CURSOR_KEY,
      source: "acadmate-ng",
      subjectCode: "MULTI",
      examBody: "JAMB",
      nextPage: nextIdx + 1,
      totalHarvested: cumulative,
      status: completed ? "completed" : "active",
      updatedAt: new Date().toISOString(),
    });

    if (completed) break;
  }

  if (endIdx < pageUrls.length) hasMoreWork = true;
  return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
