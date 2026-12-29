import * as cheerio from "cheerio";
import pLimit from "p-limit";
import { ExamBody, RawHarvestedQuestion } from "../lib/types.js";
import { USER_AGENT_POOL } from "../lib/http.js";
import { cleanHtmlFragmentToMd, normalizeExamBody, normalizeSubjectCode } from "../lib/normalize.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

const SMARTEST_SITEMAP_URL = "https://smartest.ng/sitemap.xml";
const SMARTEST_CURSOR_KEY = "smartest:papers:v1";

function parseSmartestPaperMeta(url: string): {
  subjectSlug: string;
  subjectCode: string;
  examBody: ExamBody;
  examYear: number;
  paperSlug: string;
} | null {
  const m = url.match(/\/past-questions\/([a-z0-9-]+)\/([a-z0-9-]+)\/?$/i);
  if (!m) return null;
  const subjectSlug = m[1].toLowerCase();
  const paperSlug = m[2].toLowerCase();
  const subjectCode = normalizeSubjectCode(subjectSlug);
  if (!subjectCode) return null;

  const ym = paperSlug.match(/^([a-z-]+?)-(\d{4})$/);
  if (!ym) return null;
  const rawExam = ym[1];
  const examYear = Number.parseInt(ym[2], 10);
  if (examYear < 1975 || examYear > 2030) return null;

  const { examBody } = normalizeExamBody(rawExam === "utme" ? "JAMB" : rawExam);
  return { subjectSlug, subjectCode, examBody, examYear, paperSlug };
}

export function extractSmartestQuestionsFromHtml(
  html: string,
  pageUrl: string
): RawHarvestedQuestion[] {
  const meta = parseSmartestPaperMeta(pageUrl);
  if (!meta) return [];

  const $ = cheerio.load(html);
  const results: RawHarvestedQuestion[] = [];

  $("li.pq-q").each((idx, el) => {
    const $li = $(el);
    const qIdAttr = $li.attr("id") ?? `q${idx + 1}`;
    const qNumMatch = $li.find(".pq-n").first().text().match(/(\d+)/);
    const questionNumber = qNumMatch ? Number.parseInt(qNumMatch[1], 10) : idx + 1;

    // Preserve KaTeX TeX annotations if present before extracting HTML
    $li.find(".katex").each((_, kEl) => {
      const tex = $(kEl).find('annotation[encoding="application/x-tex"]').first().text().trim();
      if (tex) $(kEl).replaceWith(`$${tex}$`);
    });

    const imageUrls: string[] = [];
    const seenImgs = new Set<string>();
    const addImg = (src: string | undefined) => {
      if (!src) return;
      const trimmed = src.trim();
      if (!trimmed || trimmed.startsWith("data:") || /wordmark|logo|favicon|avatar|icon/i.test(trimmed)) return;
      const abs = /^https?:\/\//i.test(trimmed)
        ? trimmed
        : new URL(trimmed, "https://smartest.ng").toString();
      if (!seenImgs.has(abs)) {
        seenImgs.add(abs);
        imageUrls.push(abs);
      }
    };

    // Grab question stem & diagram images (exclude anything inside <details class="pq-ans">)
    $li.find(".qc-pic img, .pq-stem img").each((_, img) => addImg($(img).attr("src")));

    const stemHtml = $li.find(".pq-stem").first().html() ?? "";
    const stemMd = cleanHtmlFragmentToMd(stemHtml);
    if (stemMd.length < 6) return;

    // Optional passage / instruction block inside the question card
    const passageEl = $li.find(".pq-passage, .pq-instruction, blockquote").first();
    const rawPassage = passageEl.length > 0 ? cleanHtmlFragmentToMd(passageEl.html() ?? "") : "";
    const passageText = rawPassage.length >= 40 ? rawPassage : null;

    const options: Array<{ key: string; textMd: string }> = [];
    $li.find("ol.pq-opts button.pq-o").each((_, btn) => {
      const $btn = $(btn);
      const key = ($btn.attr("data-o") ?? $btn.find("i").first().text() ?? "").trim().toUpperCase();
      if (!/^[A-E]$/.test(key)) return;
      // Option images if any
      $btn.find("img").each((__, img) => addImg($(img).attr("src")));
      const optSpan = $btn.find(".qc").first();
      const textMd = cleanHtmlFragmentToMd(optSpan.length > 0 ? optSpan.html() ?? "" : $btn.html() ?? "")
        .replace(/^[A-E]\s+/, "")
        .trim();
      if (textMd) options.push({ key, textMd });
    });

    if (options.length < 2) return;

    const rawAns = ($li.find("details.pq-ans").first().attr("data-k") ?? "").trim().toUpperCase();
    const answerKey = /^[A-E]$/.test(rawAns) ? rawAns : null;

    results.push({
      sourceId: `smartest:${meta.subjectSlug}:${meta.paperSlug}:${qIdAttr}`,
      sourceUrl: `${pageUrl}#${qIdAttr}`,
      examBody: meta.examBody,
      examYear: meta.examYear,
      questionNumber,
      subjectCode: meta.subjectCode,
      paperType: "OBJ",
      passageText,
      stemMd,
      options,
      answerKey,
      explanationMd: null,
      imageUrls,
    });
  });

  return results;
}

async function discoverSmartestPaperUrls(): Promise<string[]> {
  const res = await fetch(SMARTEST_SITEMAP_URL, {
    headers: { "User-Agent": USER_AGENT_POOL[0] },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) return [];
  const xml = await res.text();
  const urls = new Set<string>();
  for (const m of xml.matchAll(/<loc>([^<]+)<\/loc>/gi)) {
    const u = (m[1] ?? "").trim();
    if (parseSmartestPaperMeta(u)) urls.add(u);
  }
  return Array.from(urls).sort();
}

export async function harvestSmartestNg(
  ingestor: VaultIngestor,
  options: {
    maxPapersThisRun?: number;
    concurrency?: number;
    deadlineEpochMs: number;
  }
) {
  const maxPapersThisRun = options.maxPapersThisRun ?? 120;
  const concurrency = options.concurrency ?? 4;
  const cursors = await loadCursors();
  const existing = cursors.find((c) => c.cursorKey === SMARTEST_CURSOR_KEY);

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
    paperUrls = await discoverSmartestPaperUrls();
  } catch (err) {
    console.warn("[Smartest] Sitemap fetch failed:", err);
    return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork: false };
  }

  if (paperUrls.length === 0) {
    return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork: false };
  }

  let startIdx = Math.max(0, (existing?.nextPage ?? 1) - 1);
  let cumulative = existing?.totalHarvested ?? 0;
  const endIdx = Math.min(paperUrls.length, startIdx + maxPapersThisRun);
  const limit = pLimit(concurrency);

  const chunkSize = 12;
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
          if (idx > 0) await new Promise((r) => setTimeout(r, 200));
          try {
            const res = await fetch(url, {
              headers: { "User-Agent": USER_AGENT_POOL[(i + idx) % USER_AGENT_POOL.length] },
              signal: AbortSignal.timeout(18_000),
            });
            if (!res.ok) return [];
            const html = await res.text();
            return extractSmartestQuestionsFromHtml(html, url);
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
        `[Smartest] Papers ${i + 1}..${i + slice.length}/${paperUrls.length}: ${batchItems.length} Qs (+${stats.newCanonical} new, ${stats.clonesLinked} clones)`
      );
    }

    const nextIdx = i + slice.length;
    const completed = nextIdx >= paperUrls.length;
    await upsertCursor({
      cursorKey: SMARTEST_CURSOR_KEY,
      source: "smartest-ng",
      subjectCode: "MULTI",
      examBody: "MULTI",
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
