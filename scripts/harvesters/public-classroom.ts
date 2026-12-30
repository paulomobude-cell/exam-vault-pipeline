import pLimit from "p-limit";
import { ExamBody, RawHarvestedQuestion } from "../lib/types.js";
import {
  fetchJsonWithHeaders,
  isHostCircuitOpen,
  loadRuntimeConfigSync,
} from "../lib/http.js";
import { cleanHtmlFragmentToMd, normalizeExamBody } from "../lib/normalize.js";
import { loadCursors, recordCursorBlock, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

const MYSCHOOL_API_BASE = "https://myschool.ng/api/web/v1/classroom";
const MYSCHOOL_IMG_BASE = "https://myschool.ng/storage/classroom/";

export const CLASSROOM_SUBJECTS: Array<{ slug: string; code: string; missingIn2025Dump?: boolean }> = [
  // Subjects absent or sparse in the 2025 SQLite dump first so they populate immediately
  { slug: "igbo", code: "IGB", missingIn2025Dump: true },
  { slug: "arabic", code: "ARB", missingIn2025Dump: true },
  { slug: "home-economics", code: "HMG", missingIn2025Dump: true },
  { slug: "hausa", code: "HAU", missingIn2025Dump: true },
  { slug: "technical-drawing", code: "TDR", missingIn2025Dump: true },
  { slug: "food-and-nutrition", code: "FDN", missingIn2025Dump: true },
  { slug: "home-management", code: "HMG", missingIn2025Dump: true },
  // Core high-volume subjects
  { slug: "english-language", code: "ENG" },
  { slug: "mathematics", code: "MTH" },
  { slug: "physics", code: "PHY" },
  { slug: "chemistry", code: "CHM" },
  { slug: "biology", code: "BIO" },
  { slug: "economics", code: "ECO" },
  { slug: "government", code: "GOV" },
  { slug: "literature-in-english", code: "LIT" },
  { slug: "commerce", code: "COM" },
  { slug: "accounts-principles-of-accounts", code: "ACC" },
  { slug: "christian-religious-knowledge-crk", code: "CRS" },
  { slug: "agricultural-science", code: "AGR" },
  { slug: "geography", code: "GEO" },
  { slug: "civic-education", code: "CIV" },
  { slug: "further-mathematics", code: "FUR_MTH" },
  { slug: "islamic-religious-knowledge-irk", code: "IRS" },
  { slug: "history", code: "HIS" },
  { slug: "computer-studies", code: "CSC" },
  { slug: "data-processing", code: "DPR" },
  { slug: "fine-arts", code: "ART" },
  { slug: "music", code: "MUS" },
  { slug: "french", code: "FRE" },
  { slug: "animal-husbandry", code: "AGR" },
  { slug: "insurance", code: "COM" },
  { slug: "yoruba", code: "YOR" },
  { slug: "book-keeping", code: "ACC" },
  { slug: "catering-craft-practice", code: "FDN" },
  { slug: "marketing", code: "MKT" },
  { slug: "physical-education", code: "PHE" },
  { slug: "office-practice", code: "COM" },
];

interface MyschoolApiOption {
  id: number;
  description: string;
  tag: string;
  is_correct: number | boolean;
}

interface MyschoolApiQuestion {
  id: number;
  question: string;
  image?: string | null;
  ref?: { content?: string | null } | null;
  options?: MyschoolApiOption[];
  collection?: { exam_year?: number | string; exam_type?: string } | null;
}

interface MyschoolApiResponse {
  status?: number | string;
  data?: {
    practice_questions?: {
      current_page?: number;
      last_page?: number;
      total?: number;
      next_page_url?: string | null;
      data?: MyschoolApiQuestion[];
    };
  };
}

function extractInlineImgUrls(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) {
    const src = (m[1] ?? "").trim();
    if (!src || src.startsWith("data:") || /avatar|logo|banner|icon/i.test(src)) continue;
    out.push(/^https?:\/\//i.test(src) ? src : `https://myschool.ng${src.startsWith("/") ? "" : "/"}${src}`);
  }
  return out;
}

export function mapMyschoolApiQuestion(
  q: MyschoolApiQuestion,
  subjectCode: string,
  subjectSlug: string,
  fallbackExamBody: ExamBody
): RawHarvestedQuestion | null {
  const rawHtml = String(q.question ?? "");
  const stemMd = cleanHtmlFragmentToMd(rawHtml);
  if (stemMd.length < 6 || /\*{2,}\s*incomplete\b/i.test(stemMd)) return null;

  const options: Array<{ key: string; textMd: string }> = [];
  let answerKey: string | null = null;
  for (const opt of q.options ?? []) {
    const key = String(opt.tag ?? "").trim().toUpperCase();
    const textMd = cleanHtmlFragmentToMd(String(opt.description ?? ""));
    if (/^[A-E]$/.test(key) && textMd) {
      options.push({ key, textMd });
      if (opt.is_correct === 1 || opt.is_correct === true) {
        answerKey = key;
      }
    }
  }

  const images = new Set<string>(extractInlineImgUrls(rawHtml));
  const rawImg = String(q.image ?? "").trim();
  if (rawImg && !rawImg.startsWith("data:") && !/no_image_placeholder/i.test(rawImg)) {
    images.add(/^https?:\/\//i.test(rawImg) ? rawImg : `${MYSCHOOL_IMG_BASE}${encodeURIComponent(rawImg)}`);
  }

  const rawRef = String(q.ref?.content ?? "");
  const passageText = rawRef ? cleanHtmlFragmentToMd(rawRef) : null;

  const rawExam = String(q.collection?.exam_type ?? fallbackExamBody);
  const { examBody, institutionCode } = normalizeExamBody(rawExam);
  const yearNum = Number.parseInt(String(q.collection?.exam_year ?? "0"), 10);
  const examYear = Number.isFinite(yearNum) && yearNum >= 1970 && yearNum <= 2030 ? yearNum : 0;

  return {
    sourceId: `myschool-api:${subjectCode}:${q.id}`,
    sourceUrl: `https://myschool.ng/classroom/${subjectSlug}/${q.id}`,
    examBody,
    institutionCode,
    examYear,
    questionNumber: q.id,
    subjectCode,
    paperType: options.length >= 2 ? "OBJ" : "THEORY",
    passageText: passageText && passageText.length >= 20 ? passageText : null,
    stemMd,
    options,
    answerKey,
    explanationMd: null,
    imageUrls: Array.from(images),
  };
}

export async function fetchMyschoolApiPage(
  subjectSlug: string,
  subjectCode: string,
  queryParams: string,
  fallbackExamBody: ExamBody,
  pageNum: number
): Promise<{
  items: RawHarvestedQuestion[];
  rawCount: number;
  total: number;
  hasNextPage: boolean;
  lastPage: number;
  blocked: boolean;
  notFound: boolean;
}> {
  const qs = queryParams ? `${queryParams}&page=${pageNum}` : `page=${pageNum}`;
  const url = `${MYSCHOOL_API_BASE}/${subjectSlug}?${qs}`;
  const { data, status, blocked } = await fetchJsonWithHeaders<MyschoolApiResponse>(
    url,
    {
      Referer: `https://myschool.ng/classroom/${subjectSlug}`,
    },
    undefined,
    { allowPlaywrightFallback: false }
  );

  if (blocked) {
    return { items: [], rawCount: 0, total: 0, hasNextPage: false, lastPage: 0, blocked: true, notFound: false };
  }
  if (status === 404) {
    return { items: [], rawCount: 0, total: 0, hasNextPage: false, lastPage: 0, blocked: false, notFound: true };
  }
  if (!data || typeof data !== "object") {
    return { items: [], rawCount: 0, total: 0, hasNextPage: false, lastPage: 0, blocked: true, notFound: false };
  }
  const apiStatus = data.status;
  if (apiStatus !== undefined && apiStatus !== null && Number(apiStatus) !== 1) {
    // A 200 response with a non-success envelope is not a real end-of-stream signal.
    return { items: [], rawCount: 0, total: 0, hasNextPage: false, lastPage: 0, blocked: true, notFound: false };
  }
  const pq = data.data?.practice_questions;
  if (!pq || !Array.isArray(pq.data)) {
    return { items: [], rawCount: 0, total: 0, hasNextPage: false, lastPage: 0, blocked: true, notFound: false };
  }

  const rawList = pq.data;
  const items: RawHarvestedQuestion[] = [];
  for (const q of rawList) {
    const mapped = mapMyschoolApiQuestion(q, subjectCode, subjectSlug, fallbackExamBody);
    if (mapped) items.push(mapped);
  }

  const lastPage = Number(pq.last_page ?? pageNum);
  const total = Number(pq.total ?? rawList.length);
  const hasNextPage = Boolean(pq.next_page_url) || (lastPage > 0 && pageNum < lastPage);
  return { items, rawCount: rawList.length, total, hasNextPage, lastPage, blocked: false, notFound: false };
}

export interface ClassroomStream {
  cursorKey: string;
  subjectSlug: string;
  subjectCode: string;
  queryParams: string;
  fallbackExamBody: ExamBody;
}

export function buildClassroomStreams(subjectFilter?: string): ClassroomStream[] {
  const subjects = subjectFilter
    ? CLASSROOM_SUBJECTS.filter(
        (s) => s.code === subjectFilter.toUpperCase() || s.slug === subjectFilter.toLowerCase()
      )
    : CLASSROOM_SUBJECTS;

  const streams: ClassroomStream[] = [];

  // Wave 6 Lane 1 — targeted archive gap fills (myschool.ng API supports
  // exam_type=neco|waec|jamb plus exam_year and type=theory filters).
  // 1) NECO is the biggest Nigerian gap (2015–2023 and 2025 near-zero).
  for (const s of subjects) {
    streams.push({
      cursorKey: `classroom-archive:neco:${s.slug}`,
      subjectSlug: s.slug,
      subjectCode: s.code,
      queryParams: "exam_type=neco",
      fallbackExamBody: "NECO",
    });
  }
  // 2) WAEC theory (objective is already dense in the 2025 SQLite dump).
  for (const s of subjects) {
    streams.push({
      cursorKey: `classroom-archive:waec-theory:${s.slug}`,
      subjectSlug: s.slug,
      subjectCode: s.code,
      queryParams: "exam_type=waec&type=theory",
      fallbackExamBody: "WAEC",
    });
  }
  // 3) WAEC 2025 (missing from the 2025 dump) and JAMB 2025.
  for (const s of subjects) {
    streams.push({
      cursorKey: `classroom-archive:waec-y2025:${s.slug}`,
      subjectSlug: s.slug,
      subjectCode: s.code,
      queryParams: "exam_type=waec&exam_year=2025",
      fallbackExamBody: "WAEC",
    });
  }
  for (const s of subjects) {
    streams.push({
      cursorKey: `classroom-archive:jamb-y2025:${s.slug}`,
      subjectSlug: s.slug,
      subjectCode: s.code,
      queryParams: "exam_type=jamb&exam_year=2025",
      fallbackExamBody: "JAMB",
    });
  }
  // 4) All-years catch-up for the 7 subjects absent from the 2025 SQLite dump.
  for (const s of subjects.filter((x) => x.missingIn2025Dump)) {
    streams.push({
      cursorKey: `classroom-api-v2:${s.slug}:full`,
      subjectSlug: s.slug,
      subjectCode: s.code,
      queryParams: "",
      fallbackExamBody: "WAEC",
    });
  }
  return streams;
}

export async function harvestPublicClassroom(
  ingestor: VaultIngestor,
  options: {
    subjectFilter?: string;
    maxPagesThisRun: number;
    deadlineEpochMs: number;
  }
) {
  const cfg = loadRuntimeConfigSync();
  const cursors = await loadCursors();
  const cursorMap = new Map(cursors.map((c) => [c.cursorKey, c]));

  let pagesCrawled = 0;
  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let hasMoreWork = false;

  if (isHostCircuitOpen("https://myschool.ng")) {
    console.log("[MyschoolAPI] myschool.ng circuit is open — skipping classroom archive this leg.");
    return { pagesCrawled, fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork: false };
  }

  const streams = buildClassroomStreams(options.subjectFilter);
  const maxPages = Math.min(Math.max(options.maxPagesThisRun, 120), 250);
  const concurrency = 2;
  const limit = pLimit(concurrency);
  let hostBlocked = false;

  for (const stream of streams) {
    if (hostBlocked || isHostCircuitOpen("https://myschool.ng")) break;
    if (pagesCrawled >= maxPages || Date.now() >= options.deadlineEpochMs) {
      hasMoreWork = true;
      break;
    }

    const existing = cursorMap.get(stream.cursorKey);
    if (existing && existing.status !== "active") {
      continue;
    }
    if (existing?.nextRetryAfter) {
      const retryMs = Date.parse(existing.nextRetryAfter);
      if (Number.isFinite(retryMs) && retryMs > Date.now()) continue;
    }

    let pageNum = Math.max(1, existing?.nextPage ?? 1);
    let cumulative = existing?.totalHarvested ?? 0;

    while (pagesCrawled < maxPages && Date.now() < options.deadlineEpochMs) {
      const remaining = Math.min(concurrency * 2, maxPages - pagesCrawled);
      const batchPages = Array.from({ length: remaining }, (_, i) => pageNum + i);

      const results = await Promise.all(
        batchPages.map((p) =>
          limit(async () => {
            if (p > pageNum) {
              await new Promise((r) => setTimeout(r, Math.min(cfg.requestDelayMs, 300)));
            }
            return {
              page: p,
              res: await fetchMyschoolApiPage(
                stream.subjectSlug,
                stream.subjectCode,
                stream.queryParams,
                stream.fallbackExamBody,
                p
              ),
            };
          })
        )
      );

      let hitBlock = false;
      let hitNotFound = false;
      let reachedEnd = false;
      let lastSuccessfulPage = pageNum - 1;
      const batchItems: RawHarvestedQuestion[] = [];

      for (const { page, res } of results) {
        if (res.blocked) {
          hitBlock = true;
          break;
        }
        if (res.notFound) {
          hitNotFound = true;
          reachedEnd = true;
          break;
        }
        pagesCrawled++;
        if (res.rawCount === 0) {
          reachedEnd = true;
          break;
        }
        batchItems.push(...res.items);
        lastSuccessfulPage = page;
        if (!res.hasNextPage) {
          reachedEnd = true;
          break;
        }
      }

      if (batchItems.length > 0) {
        const stats = await ingestor.ingestBatch(batchItems);
        fetched += batchItems.length;
        cumulative += batchItems.length;
        newCanonical += stats.newCanonical;
        clonesLinked += stats.clonesLinked;
        keyConflicts += stats.keyConflicts;
        console.log(
          `[MyschoolAPI] ${stream.cursorKey} pages ${pageNum}..${lastSuccessfulPage}: ${batchItems.length} Qs (+${stats.newCanonical} new, ${stats.clonesLinked} clones)`
        );
      }

      if (hitBlock) {
        await recordCursorBlock(
          {
            cursorKey: stream.cursorKey,
            source: "public-classroom",
            subjectCode: stream.subjectCode,
            examBody: stream.fallbackExamBody,
            nextPage: Math.max(pageNum, lastSuccessfulPage + 1),
            totalHarvested: cumulative,
            lastError: "myschool_api_waf_or_network_block",
          },
          existing
        );
        hostBlocked = true;
        hasMoreWork = false;
        break;
      }

      if (hitNotFound) {
        await upsertCursor({
          cursorKey: stream.cursorKey,
          source: "public-classroom",
          subjectCode: stream.subjectCode,
          examBody: stream.fallbackExamBody,
          nextPage: pageNum,
          totalHarvested: cumulative,
          status: "completed",
          consecutiveBlocks: 0,
          nextRetryAfter: null,
          lastError: "subject_endpoint_404",
          updatedAt: new Date().toISOString(),
        });
        console.log(`[MyschoolAPI] ${stream.cursorKey} endpoint returned 404 — marking completed.`);
        break;
      }

      const nextPage = lastSuccessfulPage + 1;
      const effectiveNextPage = reachedEnd ? Math.max(1, lastSuccessfulPage) : nextPage;
      await upsertCursor({
        cursorKey: stream.cursorKey,
        source: "public-classroom",
        subjectCode: stream.subjectCode,
        examBody: stream.fallbackExamBody,
        nextPage: effectiveNextPage,
        totalHarvested: cumulative,
        status: reachedEnd ? "completed" : "active",
        consecutiveBlocks: 0,
        nextRetryAfter: null,
        updatedAt: new Date().toISOString(),
      });

      if (reachedEnd) break;
      pageNum = nextPage;
    }

    if (hostBlocked) break;
    if (pagesCrawled >= maxPages || Date.now() >= options.deadlineEpochMs) {
      hasMoreWork = true;
      break;
    }
  }

  return { pagesCrawled, fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
