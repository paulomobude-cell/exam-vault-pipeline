import { RawHarvestedQuestion } from "../lib/types.js";
import { fetchJsonWithHeaders, isHostCircuitOpen } from "../lib/http.js";
import { extractMcqsFromHtmlArticle } from "./passnownow.js";
import { loadCursors, recordCursorBlock, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

/**
 * MySchoolGist (`https://myschoolgist.com`) Zero-Key WP-JSON Harvester:
 * Harvests public JAMB UTME (including prescribed novel Q&As like The Lekki Headmaster),
 * Post-UTME university screening questions, and WAEC/NECO practice sets.
 */
interface WpPost {
  id: number;
  link: string;
  title?: { rendered?: string };
  content?: { rendered?: string };
}

const MSG_STREAMS = [
  { key: "myschoolgist:post-utme", query: "Post UTME Past Questions", examHint: "POST_UTME" },
  { key: "myschoolgist:jamb-questions", query: "JAMB Questions and Answers", examHint: "JAMB" },
  { key: "myschoolgist:waec-questions", query: "WAEC Questions and Answers", examHint: "WAEC" },
];

export async function harvestMySchoolGist(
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

  outer: for (const stream of MSG_STREAMS) {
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

      const url = `https://myschoolgist.com/wp-json/wp/v2/posts?search=${encodeURIComponent(stream.query)}&per_page=20&page=${pageNum}&_fields=id,link,title,content`;
      if (isHostCircuitOpen(url)) break outer;

      console.log(`[MySchoolGist] Fetching '${stream.query}' page ${pageNum}...`);
      const { data, status, blocked, circuitOpen } = await fetchJsonWithHeaders<WpPost[]>(url, {}, "myschoolgist");

      if (status === 400 || status === 404 || (Array.isArray(data) && data.length === 0)) {
        await upsertCursor({
          cursorKey: stream.key,
          source: "myschoolgist",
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
        await recordCursorBlock(
          {
            cursorKey: stream.key,
            source: "myschoolgist",
            subjectCode: "MULTI",
            examBody: stream.examHint,
            nextPage: pageNum,
            totalHarvested: cumulative,
          },
          existing
        );
        if (circuitOpen || isHostCircuitOpen(url)) break outer;
        break;
      }

      const batch: RawHarvestedQuestion[] = [];
      for (const post of data) {
        batch.push(
          ...extractMcqsFromHtmlArticle(
            post.title?.rendered ?? "",
            post.content?.rendered ?? "",
            post.link,
            `myschoolgist:${post.id}`,
            stream.examHint
          )
        );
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
        cursorKey: stream.key,
        source: "myschoolgist",
        subjectCode: "MULTI",
        examBody: stream.examHint,
        nextPage: pageNum,
        totalHarvested: cumulative,
        status: data.length < 20 ? "completed" : "active",
        consecutiveBlocks: 0,
        nextRetryAfter: null,
        updatedAt: new Date().toISOString(),
      });

      if (data.length < 20) break;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  return { pagesCrawled, fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
