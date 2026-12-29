import { RawHarvestedQuestion } from "../lib/types.js";
import { extractMcqsFromHtmlArticle } from "./passnownow.js";
import { loadCursors, recordCursorBlock, upsertCursor, VaultIngestor } from "../lib/git-vault.js";
import { classifyHttpResponse, HostCircuitBreaker } from "../lib/waf-circuit.js";

/**
 * Zero-WAF Nigerian Exam WP-JSON Portals Harvester:
 * Pulls published JAMB, WAEC, NECO & Post-UTME past question posts directly from
 * open WordPress REST APIs (flashlearners.com, classnotes.ng, awajis.com) without
 * requiring proxies or Playwright, bounded by persistent HostCircuitBreaker.
 */
interface WpPost {
  id: number;
  link: string;
  title?: { rendered?: string };
  content?: { rendered?: string };
}

interface PortalStream {
  key: string;
  host: string;
  baseApi: string;
  query: string;
  examHint: string;
  maxPages: number;
}

const PORTAL_STREAMS: PortalStream[] = [
  {
    key: "wp-portal:flashlearners:jamb",
    host: "flashlearners.com",
    baseApi: "https://flashlearners.com/wp-json/wp/v2/posts",
    query: "JAMB Past Questions",
    examHint: "JAMB",
    maxPages: 40,
  },
  {
    key: "wp-portal:flashlearners:waec",
    host: "flashlearners.com",
    baseApi: "https://flashlearners.com/wp-json/wp/v2/posts",
    query: "WAEC Past Questions",
    examHint: "WAEC",
    maxPages: 40,
  },
  {
    key: "wp-portal:flashlearners:neco",
    host: "flashlearners.com",
    baseApi: "https://flashlearners.com/wp-json/wp/v2/posts",
    query: "NECO Past Questions",
    examHint: "NECO",
    maxPages: 25,
  },
  {
    key: "wp-portal:flashlearners:post-utme",
    host: "flashlearners.com",
    baseApi: "https://flashlearners.com/wp-json/wp/v2/posts",
    query: "Post UTME Past Questions",
    examHint: "POST_UTME",
    maxPages: 25,
  },
  {
    key: "wp-portal:classnotes:waec",
    host: "classnotes.ng",
    baseApi: "https://classnotes.ng/wp-json/wp/v2/posts",
    query: "WAEC Past Questions",
    examHint: "WAEC",
    maxPages: 35,
  },
  {
    key: "wp-portal:classnotes:jamb",
    host: "classnotes.ng",
    baseApi: "https://classnotes.ng/wp-json/wp/v2/posts",
    query: "JAMB Questions",
    examHint: "JAMB",
    maxPages: 35,
  },
  {
    key: "wp-portal:awajis:waec",
    host: "awajis.com",
    baseApi: "https://awajis.com/wp-json/wp/v2/posts",
    query: "WAEC Past Questions",
    examHint: "WAEC",
    maxPages: 30,
  },
  {
    key: "wp-portal:awajis:jamb",
    host: "awajis.com",
    baseApi: "https://awajis.com/wp-json/wp/v2/posts",
    query: "JAMB Past Questions",
    examHint: "JAMB",
    maxPages: 30,
  },
];

export async function harvestWpExamPortals(
  ingestor: VaultIngestor,
  options: { maxPagesThisRun: number; deadlineEpochMs: number }
) {
  const cursors = await loadCursors();
  const cursorMap = new Map(cursors.map((c) => [c.cursorKey, c]));
  const breaker = new HostCircuitBreaker();
  await breaker.load();

  let pagesCrawled = 0;
  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let hasMoreWork = false;

  try {
    outer: for (const stream of PORTAL_STREAMS) {
      const existing = cursorMap.get(stream.key);
      if (
        existing?.status === "completed" ||
        existing?.status === "blocked" ||
        existing?.status === "asn_quarantined"
      ) {
        continue;
      }
      if (breaker.isOpen(stream.baseApi)) {
        continue;
      }

      let pageNum = Math.max(1, existing?.nextPage ?? 1);
      let cumulative = existing?.totalHarvested ?? 0;
      let zeroYieldPages = existing?.zeroYieldPages ?? 0;

      while (true) {
        if (pagesCrawled >= options.maxPagesThisRun || Date.now() >= options.deadlineEpochMs) {
          hasMoreWork = true;
          break outer;
        }
        if (pageNum > stream.maxPages) {
          await upsertCursor({
            cursorKey: stream.key,
            source: "wp-portals",
            subjectCode: "MULTI",
            examBody: stream.examHint,
            nextPage: pageNum,
            totalHarvested: cumulative,
            status: "completed",
            consecutiveBlocks: 0,
            nextRetryAfter: null,
            zeroYieldPages,
            updatedAt: new Date().toISOString(),
          });
          break;
        }

        const url = `${stream.baseApi}?search=${encodeURIComponent(stream.query)}&per_page=20&page=${pageNum}&_fields=id,link,title,content`;
        if (breaker.isOpen(url)) break;

        console.log(`[WpPortals] Fetching ${stream.host} '${stream.query}' page ${pageNum}...`);
        let posts: WpPost[] = [];
        try {
          const res = await fetch(url, {
            headers: {
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
              Accept: "application/json",
            },
            signal: AbortSignal.timeout(16_000),
          });
          const bodyText = await res.text();

          if (res.status === 400 || res.status === 404) {
            await upsertCursor({
              cursorKey: stream.key,
              source: "wp-portals",
              subjectCode: "MULTI",
              examBody: stream.examHint,
              nextPage: pageNum,
              totalHarvested: cumulative,
              status: "completed",
              consecutiveBlocks: 0,
              nextRetryAfter: null,
              zeroYieldPages,
              updatedAt: new Date().toISOString(),
            });
            break;
          }

          const kind = classifyHttpResponse(res.status, bodyText.slice(0, 4096));
          if (kind !== "ok") {
            breaker.recordOutcome(url, kind, res.status, `wp_${res.status}`);
            await recordCursorBlock(
              {
                cursorKey: stream.key,
                source: "wp-portals",
                subjectCode: "MULTI",
                examBody: stream.examHint,
                nextPage: pageNum,
                totalHarvested: cumulative,
              },
              existing
            );
            break;
          }

          const parsed = JSON.parse(bodyText);
          if (!Array.isArray(parsed)) {
            breaker.recordOutcome(url, "waf_block", res.status, "non_array_wp_json");
            await recordCursorBlock(
              {
                cursorKey: stream.key,
                source: "wp-portals",
                subjectCode: "MULTI",
                examBody: stream.examHint,
                nextPage: pageNum,
                totalHarvested: cumulative,
              },
              existing
            );
            break;
          }

          breaker.recordOutcome(url, "ok", res.status);
          posts = parsed as WpPost[];
        } catch (err) {
          breaker.recordOutcome(url, "transient_error", undefined, String(err));
          break;
        }

        if (posts.length === 0) {
          await upsertCursor({
            cursorKey: stream.key,
            source: "wp-portals",
            subjectCode: "MULTI",
            examBody: stream.examHint,
            nextPage: pageNum,
            totalHarvested: cumulative,
            status: "completed",
            consecutiveBlocks: 0,
            nextRetryAfter: null,
            zeroYieldPages,
            updatedAt: new Date().toISOString(),
          });
          break;
        }

        const batch: RawHarvestedQuestion[] = [];
        for (const post of posts) {
          const extracted = extractMcqsFromHtmlArticle(
            post.title?.rendered ?? "",
            post.content?.rendered ?? "",
            post.link,
            `wp:${stream.host}:${post.id}`,
            stream.examHint
          );
          for (const q of extracted) {
            if (q.options.length >= 3) batch.push(q);
          }
        }

        pagesCrawled++;
        if (batch.length > 0) {
          const stats = await ingestor.ingestBatch(batch);
          fetched += batch.length;
          cumulative += batch.length;
          newCanonical += stats.newCanonical;
          clonesLinked += stats.clonesLinked;
          keyConflicts += stats.keyConflicts;
          zeroYieldPages = 0;
        } else {
          zeroYieldPages++;
        }

        pageNum++;
        const exhausted = posts.length < 20 || zeroYieldPages >= 6;
        await upsertCursor({
          cursorKey: stream.key,
          source: "wp-portals",
          subjectCode: "MULTI",
          examBody: stream.examHint,
          nextPage: pageNum,
          totalHarvested: cumulative,
          status: exhausted ? "completed" : "active",
          consecutiveBlocks: 0,
          nextRetryAfter: null,
          zeroYieldPages,
          updatedAt: new Date().toISOString(),
        });

        if (exhausted) break;
        await new Promise((r) => setTimeout(r, 600));
      }
    }
  } finally {
    await breaker.flush();
  }

  return { pagesCrawled, fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
