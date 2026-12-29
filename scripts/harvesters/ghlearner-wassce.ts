import * as cheerio from "cheerio";
import pLimit from "p-limit";
import { RawHarvestedQuestion } from "../lib/types.js";
import { USER_AGENT_POOL } from "../lib/http.js";
import { cleanHtmlFragmentToMd, normalizeSubjectCode } from "../lib/normalize.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

const GHLEARNER_SITEMAP_URL = "https://ghlearner.com/sitemap.xml";
const GHLEARNER_CURSOR_KEY = "ghlearner:wassce:v1";

function parseGhLearnerPaperMeta(url: string): {
  subjectSlug: string;
  subjectCode: string;
  examYear: number;
} | null {
  const m = url.match(/\/wassce\/([a-z0-9-]+)\/(\d{4})\/paper-1\/?$/i);
  if (!m) return null;
  const subjectSlug = m[1].toLowerCase();
  const examYear = Number.parseInt(m[2], 10);
  if (examYear < 1990 || examYear > 2030) return null;
  const subjectCode = normalizeSubjectCode(subjectSlug);
  if (!subjectCode) return null;
  return { subjectSlug, subjectCode, examYear };
}

export function extractGhLearnerQuestionsFromHtml(
  html: string,
  pageUrl: string
): RawHarvestedQuestion[] {
  const meta = parseGhLearnerPaperMeta(pageUrl);
  if (!meta) return [];

  const $ = cheerio.load(html);
  const results: RawHarvestedQuestion[] = [];

  $(".prose-question").each((idx, el) => {
    const $stem = $(el);
    const $card = $stem.parent();

    const imageUrls: string[] = [];
    const seenImgs = new Set<string>();
    const addImg = (src: string | undefined) => {
      if (!src) return;
      const trimmed = src.trim();
      if (!trimmed || trimmed.startsWith("data:") || /yandex|logo|avatar|featured\.jpg|icon/i.test(trimmed)) return;
      const abs = /^https?:\/\//i.test(trimmed)
        ? trimmed
        : new URL(trimmed, "https://ghlearner.com").toString();
      if (!seenImgs.has(abs)) {
        seenImgs.add(abs);
        imageUrls.push(abs);
      }
    };

    $stem.find("img").each((_, img) => addImg($(img).attr("src")));
    const stemMd = cleanHtmlFragmentToMd($stem.html() ?? "");
    if (stemMd.length < 6) return;

    const options: Array<{ key: string; textMd: string }> = [];
    const seenKeys = new Set<string>();
    $card.find('button[data-public-quiz-target="option"]').each((_, btn) => {
      const $btn = $(btn);
      const $spans = $btn.children("span");
      if ($spans.length < 2) return;
      const key = $spans.eq(0).text().trim().toUpperCase();
      if (!/^[A-E]$/.test(key) || seenKeys.has(key)) return;
      $spans.eq(1).find("img").each((__, img) => addImg($(img).attr("src")));
      const textMd = cleanHtmlFragmentToMd($spans.eq(1).html() ?? "");
      if (textMd) {
        seenKeys.add(key);
        options.push({ key, textMd });
      }
    });

    if (options.length < 2) return;

    results.push({
      sourceId: `ghlearner:wassce:${meta.subjectSlug}:${meta.examYear}:q${idx + 1}`,
      sourceUrl: pageUrl,
      examBody: "WAEC",
      examVariant: "WASSCE_GH",
      examYear: meta.examYear,
      questionNumber: idx + 1,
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

async function discoverGhLearnerPaperUrls(): Promise<string[]> {
  const res = await fetch(GHLEARNER_SITEMAP_URL, {
    headers: { "User-Agent": USER_AGENT_POOL[0] },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) return [];
  const xml = await res.text();
  const urls = new Set<string>();
  for (const m of xml.matchAll(/<loc>([^<]+)<\/loc>/gi)) {
    const u = (m[1] ?? "").trim();
    if (parseGhLearnerPaperMeta(u)) urls.add(u);
  }
  return Array.from(urls).sort();
}

export async function harvestGhLearnerWassce(
  ingestor: VaultIngestor,
  options: {
    maxPapersThisRun?: number;
    concurrency?: number;
    deadlineEpochMs: number;
  }
) {
  const maxPapersThisRun = options.maxPapersThisRun ?? 60;
  const concurrency = options.concurrency ?? 3;
  const cursors = await loadCursors();
  const existing = cursors.find((c) => c.cursorKey === GHLEARNER_CURSOR_KEY);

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
    paperUrls = await discoverGhLearnerPaperUrls();
  } catch (err) {
    console.warn("[GhLearner] Sitemap fetch failed:", err);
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
          if (idx > 0) await new Promise((r) => setTimeout(r, 250));
          try {
            const res = await fetch(url, {
              headers: { "User-Agent": USER_AGENT_POOL[(i + idx) % USER_AGENT_POOL.length] },
              signal: AbortSignal.timeout(20_000),
            });
            if (!res.ok) return [];
            const html = await res.text();
            return extractGhLearnerQuestionsFromHtml(html, url);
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
        `[GhLearner] Papers ${i + 1}..${i + slice.length}/${paperUrls.length}: ${batchItems.length} Qs (+${stats.newCanonical} new, ${stats.clonesLinked} clones)`
      );
    }

    const nextIdx = i + slice.length;
    const completed = nextIdx >= paperUrls.length;
    await upsertCursor({
      cursorKey: GHLEARNER_CURSOR_KEY,
      source: "ghlearner-wassce",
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
