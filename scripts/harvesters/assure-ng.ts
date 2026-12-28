import { RawHarvestedQuestion } from "../lib/types.js";
import { fetchJsonWithHeaders } from "../lib/http.js";
import { extractMcqsFromHtmlArticle } from "./passnownow.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

interface AssureWpPost {
  id: number;
  link: string;
  title?: { rendered?: string };
  content?: { rendered?: string };
}

const ASSURE_SEARCH_STREAMS = [
  { key: "assure:wassce", query: "WASSCE", examHint: "WAEC" },
  { key: "assure:neco", query: "NECO", examHint: "NECO" },
  { key: "assure:jamb", query: "JAMB", examHint: "JAMB" },
];

export async function harvestAssurePortal(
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

  outer: for (const stream of ASSURE_SEARCH_STREAMS) {
    const existing = cursorMap.get(stream.key);
    // Respect 'blocked' cooldown until hourly-autotune flips it back to 'active'
    if (existing?.status === "completed" || existing?.status === "blocked") continue;

    let pageNum = existing?.nextPage ?? 1;
    let cumulative = existing?.totalHarvested ?? 0;

    while (true) {
      if (pagesCrawled >= options.maxPagesThisRun || Date.now() >= options.deadlineEpochMs) {
        hasMoreWork = true;
        break outer;
      }

      const url = `https://www.assure.ng/wp-json/wp/v2/posts?search=${encodeURIComponent(stream.query)}&per_page=20&page=${pageNum}&_fields=id,link,title,content`;
      console.log(`[Assure.ng] Fetching ${stream.query} assessments page ${pageNum}...`);
      const { data, status, blocked } = await fetchJsonWithHeaders<AssureWpPost[]>(url, {}, "assure");

      if (status === 400 || status === 404 || (Array.isArray(data) && data.length === 0)) {
        await upsertCursor({
          cursorKey: stream.key,
          source: "assure",
          subjectCode: "MULTI",
          examBody: stream.examHint,
          nextPage: pageNum,
          totalHarvested: cumulative,
          status: "completed",
          updatedAt: new Date().toISOString(),
        });
        break;
      }

      if (blocked || !data) {
        await upsertCursor({
          cursorKey: stream.key,
          source: "assure",
          subjectCode: "MULTI",
          examBody: stream.examHint,
          nextPage: pageNum,
          totalHarvested: cumulative,
          status: "blocked",
          updatedAt: new Date().toISOString(),
        });
        break;
      }

      const batch: RawHarvestedQuestion[] = [];
      for (const post of data) {
        const title = post.title?.rendered ?? "";
        if (!/Question|Assessment|Practice\s+Test|Quiz/i.test(title)) continue;
        batch.push(
          ...extractMcqsFromHtmlArticle(
            title,
            post.content?.rendered ?? "",
            post.link,
            `assure:${post.id}`,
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
        source: "assure",
        subjectCode: "MULTI",
        examBody: stream.examHint,
        nextPage: pageNum,
        totalHarvested: cumulative,
        status: data.length < 20 ? "completed" : "active",
        updatedAt: new Date().toISOString(),
      });

      if (data.length < 20) break;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  return { pagesCrawled, fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
