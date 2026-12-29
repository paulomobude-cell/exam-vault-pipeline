import * as cheerio from "cheerio";
import { RawHarvestedQuestion } from "../lib/types.js";
import { fetchHtmlWithFallback, isHostCircuitOpen } from "../lib/http.js";
import { cleanHtmlFragmentToMd, normalizeExamBody, normalizeSubjectCode } from "../lib/normalize.js";
import { extractMcqsFromHtmlArticle } from "./passnownow.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

/**
 * WAEC Official e-Learning Portal (`waeconline.org.ng/e-learning`) Harvester:
 * Zero-key public HTML harvester for WASSCE past questions, syllabus topics, and official diagrams.
 */
const WAEC_ELEARNING_STREAMS = [
  { key: "waec-elearning:english", url: "https://www.waeconline.org.ng/e-learning/English/engmain.html", subjectCode: "ENG" },
  { key: "waec-elearning:maths", url: "https://www.waeconline.org.ng/e-learning/Mathematics/mathmain.html", subjectCode: "MTH" },
  { key: "waec-elearning:physics", url: "https://www.waeconline.org.ng/e-learning/Physics/phymain.html", subjectCode: "PHY" },
  { key: "waec-elearning:chemistry", url: "https://www.waeconline.org.ng/e-learning/Chemistry/chemmain.html", subjectCode: "CHM" },
  { key: "waec-elearning:biology", url: "https://www.waeconline.org.ng/e-learning/Biology/biomain.html", subjectCode: "BIO" },
  { key: "waec-elearning:economics", url: "https://www.waeconline.org.ng/e-learning/Economics/ecomain.html", subjectCode: "ECO" },
  { key: "waec-elearning:government", url: "https://www.waeconline.org.ng/e-learning/Government/govmain.html", subjectCode: "GOV" },
  { key: "waec-elearning:geography", url: "https://www.waeconline.org.ng/e-learning/Geography/geomain.html", subjectCode: "GEO" },
  { key: "waec-elearning:agric", url: "https://www.waeconline.org.ng/e-learning/Agric/agricmain.html", subjectCode: "AGR" },
  { key: "waec-elearning:commerce", url: "https://www.waeconline.org.ng/e-learning/Commerce/commain.html", subjectCode: "COM" },
  { key: "waec-elearning:accounts", url: "https://www.waeconline.org.ng/e-learning/Accounts/accmain.html", subjectCode: "ACC" },
  { key: "waec-elearning:crs", url: "https://www.waeconline.org.ng/e-learning/CRS/crsmain.html", subjectCode: "CRS" },
  { key: "waec-elearning:literature", url: "https://www.waeconline.org.ng/e-learning/Literature/litmain.html", subjectCode: "LIT" },
  { key: "waec-elearning:civic", url: "https://www.waeconline.org.ng/e-learning/Civic/civicmain.html", subjectCode: "CIV" },
];

export async function harvestWaecElearning(
  ingestor: VaultIngestor,
  options: { maxPagesThisRun: number; deadlineEpochMs: number }
) {
  const cursors = await loadCursors();
  const completed = new Set(cursors.filter((c) => c.status === "completed").map((c) => c.cursorKey));

  let pagesCrawled = 0;
  let consecutiveFailures = 0;
  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let hasMoreWork = false;

  for (const stream of WAEC_ELEARNING_STREAMS) {
    if (completed.has(stream.key)) continue;
    if (pagesCrawled >= options.maxPagesThisRun || Date.now() >= options.deadlineEpochMs) {
      hasMoreWork = true;
      break;
    }
    if (isHostCircuitOpen(stream.url)) break;

    const mainRes = await fetchHtmlWithFallback(stream.url, {
      timeoutMs: 10_000,
      allowPlaywrightFallback: false,
      adapterName: "waec-elearning",
    });
    pagesCrawled++;
    if (!mainRes.html) {
      consecutiveFailures++;
      if (consecutiveFailures >= 2) {
        console.warn("[WaecElearning] waeconline.org.ng unreachable after 2 consecutive streams — aborting for this run.");
        break;
      }
      continue;
    }
    consecutiveFailures = 0;

    const $ = cheerio.load(mainRes.html);
    const baseDir = stream.url.slice(0, stream.url.lastIndexOf("/") + 1);
    const subLinks = new Set<string>();
    $("a[href]").each((_, a) => {
      const href = ($(a).attr("href") ?? "").trim();
      if (!href || href.startsWith("mailto:") || href.startsWith("#")) return;
      const abs = href.startsWith("http") ? href : new URL(href, baseDir).toString();
      if (abs.includes("waeconline.org.ng/e-learning/") && abs.endsWith(".html")) {
        subLinks.add(abs);
      }
    });

    const batch: RawHarvestedQuestion[] = [];
    const urlsToScan = [stream.url, ...Array.from(subLinks).slice(0, 12)];

    for (const u of urlsToScan) {
      if (Date.now() >= options.deadlineEpochMs) {
        hasMoreWork = true;
        break;
      }
      const res = u === stream.url ? mainRes : await fetchHtmlWithFallback(u, { timeoutMs: 12_000, allowPlaywrightFallback: false });
      if (!res.html) continue;
      const $p = cheerio.load(res.html);
      const title = cleanHtmlFragmentToMd($p("title").text() || stream.subjectCode);
      const htmlBody = $p("body").html() ?? "";
      const extracted = extractMcqsFromHtmlArticle(title, htmlBody, u, `waec-el:${stream.subjectCode}`, "WAEC");
      for (const q of extracted) {
        q.subjectCode = normalizeSubjectCode(q.subjectCode) || stream.subjectCode;
        const { examBody } = normalizeExamBody("WAEC");
        q.examBody = examBody;
        batch.push(q);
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
      examBody: "WAEC",
      nextPage: 1,
      totalHarvested: batch.length,
      status: "completed",
      updatedAt: new Date().toISOString(),
    });
  }

  return { pagesCrawled, fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
