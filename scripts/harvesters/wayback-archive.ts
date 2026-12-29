import * as cheerio from "cheerio";
import { RawHarvestedQuestion } from "../lib/types.js";
import { normalizeExamBody, normalizeSubjectCode } from "../lib/normalize.js";
import { extractMcqsFromHtmlArticle } from "./passnownow.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";
import { classifyHttpResponse, HostCircuitBreaker } from "../lib/waf-circuit.js";

/**
 * Internet Archive Wayback Machine CDX Harvester (Zero-Key, Zero-Proxy):
 * Expands beyond myschool.ng/classroom/* to also scan nigerianscholars.com,
 * passnownow.com, assure.ng, and myschoolgist.com snapshots with multi-page CDX
 * pagination and subject-aware matching.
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
  { key: "wayback:myschool-lit", prefix: "myschool.ng/classroom/literature-in-english*", subjectCode: "LIT" },
  { key: "wayback:myschool-com", prefix: "myschool.ng/classroom/commerce*", subjectCode: "COM" },
  { key: "wayback:myschool-acc", prefix: "myschool.ng/classroom/accounts-principles-of-accounts*", subjectCode: "ACC" },
  { key: "wayback:myschool-crs", prefix: "myschool.ng/classroom/christian-religious-knowledge-crk*", subjectCode: "CRS" },
  { key: "wayback:myschool-agr", prefix: "myschool.ng/classroom/agricultural-science*", subjectCode: "AGR" },
  { key: "wayback:myschool-civ", prefix: "myschool.ng/classroom/civic-education*", subjectCode: "CIV" },
  { key: "wayback:nigerianscholars-pq", prefix: "nigerianscholars.com/past-questions*", subjectCode: "MULTI" },
  { key: "wayback:passnownow-ssce", prefix: "passnownow.com/classwork-series-and-exercise*", subjectCode: "MULTI" },
  { key: "wayback:assure-ng", prefix: "assure.ng/*practice-test*", subjectCode: "MULTI" },
  { key: "wayback:myschoolgist-pq", prefix: "myschoolgist.com/*past-questions*", subjectCode: "MULTI" },
];

export async function harvestWaybackArchive(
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

  const breaker = new HostCircuitBreaker();
  await breaker.load();
  const cdxProbeUrl = "https://web.archive.org/cdx/search/cdx";

  try {
    for (const stream of WAYBACK_PREFIX_STREAMS) {
      const existing = cursorMap.get(stream.key);
      if (existing?.status === "completed") continue;
      if (pagesCrawled >= options.maxPagesThisRun || Date.now() >= options.deadlineEpochMs) {
        hasMoreWork = true;
        break;
      }
      if (breaker.isOpen(cdxProbeUrl)) {
        hasMoreWork = true;
        break;
      }

      const basePage = Math.max(1, existing?.nextPage ?? 1);
      const offset = (basePage - 1) * 40;
      const cdxUrl = `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(stream.prefix)}&output=json&fl=timestamp,original&filter=statuscode:200&collapse=urlkey&limit=40&offset=${offset}`;
      let rows: string[][] = [];
      let cdxOk = false;
      try {
        const res = await fetch(cdxUrl, {
          headers: { "User-Agent": "ExamVaultWaybackHarvester/3.10" },
          signal: AbortSignal.timeout(18_000),
        });
        const text = await res.text();
        const kind = classifyHttpResponse(res.status, text.slice(0, 4096));
        if (kind !== "ok") {
          breaker.recordOutcome(cdxProbeUrl, kind, res.status, `cdx_${res.status}`);
          hasMoreWork = true;
          continue;
        }
        breaker.recordOutcome(cdxProbeUrl, "ok", res.status);
        const parsed = JSON.parse(text) as string[][];
        rows = parsed.slice(1);
        cdxOk = true;
      } catch (err) {
        breaker.recordOutcome(cdxProbeUrl, "transient_error", undefined, String(err));
        hasMoreWork = true;
        continue;
      }

      const prevGapStrikes = Number((existing as { gapStrikes?: number } | undefined)?.gapStrikes ?? 0);
      if (cdxOk && rows.length === 0) {
        const nextGapStrikes = prevGapStrikes + 1;
        const skipPages = nextGapStrikes >= 2 ? 3 : 1;
        const exhaustedAfterHop = nextGapStrikes >= 4;
        await upsertCursor({
          cursorKey: stream.key,
          source: "github-datasets",
          subjectCode: stream.subjectCode,
          examBody: "MULTI",
          nextPage: basePage + skipPages,
          totalHarvested: existing?.totalHarvested ?? 0,
          status: exhaustedAfterHop ? "completed" : "active",
          updatedAt: new Date().toISOString(),
          ...({ gapStrikes: nextGapStrikes } as Record<string, unknown>),
        });
        if (!exhaustedAfterHop) hasMoreWork = true;
        continue;
      }

      const batch: RawHarvestedQuestion[] = [];
      for (const [ts, origUrl] of rows) {
        if (Date.now() >= options.deadlineEpochMs) {
          hasMoreWork = true;
          break;
        }
        const replayUrl = `https://web.archive.org/web/${ts}id_/${origUrl}`;
        if (breaker.isOpen(replayUrl)) continue;
        try {
          const res = await fetch(replayUrl, {
            headers: { "User-Agent": "ExamVaultWaybackHarvester/3.10" },
            signal: AbortSignal.timeout(12_000),
          });
          pagesCrawled++;
          const html = await res.text();
          const kind = classifyHttpResponse(res.status, html.slice(0, 4096));
          if (kind !== "ok") {
            breaker.recordOutcome(replayUrl, kind, res.status, `replay_${res.status}`);
            continue;
          }
          breaker.recordOutcome(replayUrl, "ok", res.status);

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
              const inferredSubj =
                stream.subjectCode !== "MULTI"
                  ? stream.subjectCode
                  : normalizeSubjectCode(origUrl) || "ENG";
              batch.push({
                sourceId: `wayback:${inferredSubj}:${ts}:${idx}`,
                sourceUrl: origUrl,
                examBody,
                examYear: 0,
                questionNumber: idx + 1,
                subjectCode: inferredSubj,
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
            const body = $("article, .entry-content, .post-content").first().html() ?? "";
            if (body) {
              const extracted = extractMcqsFromHtmlArticle(title, body, origUrl, `wayback:${ts}`, "JAMB");
              for (const q of extracted) {
                if (stream.subjectCode !== "MULTI") q.subjectCode = stream.subjectCode;
                batch.push(q);
              }
            }
          }
        } catch (err) {
          breaker.recordOutcome(replayUrl, "transient_error", undefined, String(err));
        }
      }

      const stats = await ingestor.ingestBatch(batch);
      fetched += batch.length;
      newCanonical += stats.newCanonical;
      clonesLinked += stats.clonesLinked;
      keyConflicts += stats.keyConflicts;

      const isExhausted = rows.length < 25 && batch.length === 0 && prevGapStrikes >= 2;
      await upsertCursor({
        cursorKey: stream.key,
        source: "github-datasets",
        subjectCode: stream.subjectCode,
        examBody: "MULTI",
        nextPage: basePage + 1,
        totalHarvested: (existing?.totalHarvested ?? 0) + batch.length,
        status: isExhausted ? "completed" : "active",
        updatedAt: new Date().toISOString(),
        ...({ gapStrikes: 0 } as Record<string, unknown>),
      });
      if (!isExhausted) hasMoreWork = true;
    }
  } finally {
    await breaker.flush();
  }

  return { pagesCrawled, fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
