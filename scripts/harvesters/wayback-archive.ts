import * as cheerio from "cheerio";
import { RawHarvestedQuestion } from "../lib/types.js";
import { normalizeExamBody, normalizeSubjectCode } from "../lib/normalize.js";
import { extractMcqsFromHtmlArticle } from "./passnownow.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

/**
 * Internet Archive Wayback Machine CDX Harvester (Zero-Key, Zero-Proxy):
 * Pulls archived `myschool.ng/classroom/*` and `nigerianscholars.com/past-questions/*` snapshots
 * directly via `web.archive.org/cdx/search/cdx` inside GitHub Actions when live WAF blocks relays.
 */
const WAYBACK_PREFIX_STREAMS = [
  { key: "wayback:myschool-eng", prefix: "myschool.ng/classroom/english-language*", subjectCode: "ENG" },
  { key: "wayback:myschool-mth", prefix: "myschool.ng/classroom/mathematics*", subjectCode: "MTH" },
  { key: "wayback:myschool-phy", prefix: "myschool.ng/classroom/physics*", subjectCode: "PHY" },
  { key: "wayback:myschool-chm", prefix: "myschool.ng/classroom/chemistry*", subjectCode: "CHM" },
  { key: "wayback:myschool-bio", prefix: "myschool.ng/classroom/biology*", subjectCode: "BIO" },
  { key: "wayback:myschool-eco", prefix: "myschool.ng/classroom/economics*", subjectCode: "ECO" },
  { key: "wayback:myschool-gov", prefix: "myschool.ng/classroom/government*", subjectCode: "GOV" },
  { key: "wayback:myschool-geo", prefix: "myschool.ng/classroom/geography*", subjectCode: "GEO" },
];

export async function harvestWaybackArchive(
  ingestor: VaultIngestor,
  options: { maxPagesThisRun: number; deadlineEpochMs: number }
) {
  const cursors = await loadCursors();
  const completed = new Set(cursors.filter((c) => c.status === "completed").map((c) => c.cursorKey));

  let pagesCrawled = 0;
  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let hasMoreWork = false;

  for (const stream of WAYBACK_PREFIX_STREAMS) {
    if (completed.has(stream.key)) continue;
    if (pagesCrawled >= options.maxPagesThisRun || Date.now() >= options.deadlineEpochMs) {
      hasMoreWork = true;
      break;
    }

    const cdxUrl = `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(stream.prefix)}&output=json&fl=timestamp,original&filter=statuscode:200&collapse=urlkey&limit=18`;
    let rows: string[][] = [];
    try {
      const res = await fetch(cdxUrl, {
        headers: { "User-Agent": "ExamVaultWaybackHarvester/3.9" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) continue;
      const parsed = (await res.json()) as string[][];
      rows = parsed.slice(1);
    } catch {
      continue;
    }

    const batch: RawHarvestedQuestion[] = [];
    for (const [ts, origUrl] of rows) {
      if (Date.now() >= options.deadlineEpochMs) {
        hasMoreWork = true;
        break;
      }
      const replayUrl = `https://web.archive.org/web/${ts}id_/${origUrl}`;
      try {
        const res = await fetch(replayUrl, {
          headers: { "User-Agent": "ExamVaultWaybackHarvester/3.9" },
          signal: AbortSignal.timeout(12_000),
        });
        pagesCrawled++;
        if (!res.ok) continue;
        const html = await res.text();
        if (/Just a moment|cf-browser-verification/i.test(html)) continue;

        const $ = cheerio.load(html);
        const cards = $(".question-item, .media").filter((_, el) => /View Explanation/i.test($(el).text()));
        cards.each((idx, card) => {
          const $c = $(card);
          const stem = ($c.find(".question-desc").first().text() || $c.find("p").first().text()).trim();
          const options: Array<{ key: string; textMd: string }> = [];
          $c.find("ul li").each((_, li) => {
            const txt = $(li).text().trim();
            const m = txt.match(/^([A-Ea-e])[.)\s]+([\s\S]+)$/);
            if (m && m[2].trim()) options.push({ key: m[1].toUpperCase(), textMd: m[2].trim() });
          });
          if (stem.length >= 6 && options.length >= 2) {
            const { examBody } = normalizeExamBody(origUrl);
            batch.push({
              sourceId: `wayback:${stream.subjectCode}:${ts}:${idx}`,
              sourceUrl: origUrl,
              examBody,
              examYear: 0,
              questionNumber: idx + 1,
              subjectCode: normalizeSubjectCode(stream.subjectCode) || stream.subjectCode,
              paperType: "OBJ",
              stemMd: stem,
              options,
              answerKey: null,
              explanationMd: null,
            });
          }
        });

        if (cards.length === 0) {
          const title = ($("title").text() || stream.subjectCode).trim();
          const body = $("article, .entry-content").first().html() ?? "";
          if (body) {
            batch.push(...extractMcqsFromHtmlArticle(title, body, origUrl, `wayback:${ts}`, "JAMB"));
          }
        }
      } catch {
        // Ignore single snapshot timeout
      }
    }

    const stats = await ingestor.ingestBatch(batch);
    fetched += batch.length;
    newCanonical += stats.newCanonical;
    clonesLinked += stats.clonesLinked;
    keyConflicts += stats.keyConflicts;

    await upsertCursor({
      cursorKey: stream.key,
      source: "github-datasets",
      subjectCode: stream.subjectCode,
      examBody: "MULTI",
      nextPage: 1,
      totalHarvested: batch.length,
      status: "completed",
      updatedAt: new Date().toISOString(),
    });
  }

  return { pagesCrawled, fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
