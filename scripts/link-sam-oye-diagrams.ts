import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import pLimit from "p-limit";
import sharp from "sharp";
import { AppearanceRecord, AssetRecord, CanonicalQuestionRecord, ExamBody } from "./lib/types.js";
import { inferSubjectFromIdentifier } from "./harvesters/github-repos.js";

interface DiagramSourceCandidates {
  subjectCode: string;
  examBody: ExamBody;
  examYear: number;
  questionNumber: number;
  urls: string[];
}

interface CachedWebpDiagram {
  repoPath: string;
  sourceUrl: string;
  width: number;
  height: number;
}

const IMAGE_TAG_REGEX =
  /(?:^|\/)(j|w|n)?(bio|biol|biology|geo|geog|geography|phy|phys|physics|chem|chm|chemistry|mth|math|maths|mathematics)_(\d{4})_qus_(\d+)(?:\.(jpg|jpeg|png|gif|webp))?$/i;

const EXTENDED_DIAGRAM_SUBJECTS = new Set(["BIO", "GEO", "PHY", "CHM", "MTH"]);

function parseImageTagName(tagOrPath: string): {
  subjectCode: string;
  examBody: ExamBody;
  examYear: number;
  questionNumber: number;
  hasExtension: boolean;
} | null {
  const m = tagOrPath.trim().match(IMAGE_TAG_REGEX);
  if (!m) return null;

  const prefix = (m[1] ?? "").toLowerCase();
  const examBody: ExamBody = prefix === "j" ? "JAMB" : prefix === "n" ? "NECO" : "WAEC";
  const subjectCode = inferSubjectFromIdentifier(m[2]);
  const examYear = Number(m[3]);
  const questionNumber = Number(m[4]);
  if (!subjectCode || !examYear || !questionNumber) return null;
  if (!EXTENDED_DIAGRAM_SUBJECTS.has(subjectCode)) return null;

  return {
    subjectCode,
    examBody,
    examYear,
    questionNumber,
    hasExtension: Boolean(m[5]),
  };
}

function parseLooseImageFilename(relPath: string): {
  subjectCode: string;
  examBody: ExamBody;
  examYear: number;
  questionNumber: number;
} | null {
  const base = relPath.split("/").pop() ?? "";
  const m = base.match(
    /^(j|w|n)?(bio|biol|biology|geo|geog|geography|phy|phys|physics|chem|chm|chemistry|mth|math|maths|mathematics)[-_]?(\d{4})[-_]?q(?:us|uestion)?[-_]?(\d+)\.(?:jpg|jpeg|png|gif|webp)$/i
  );
  if (!m) return null;
  const prefix = (m[1] ?? "").toLowerCase();
  const examBody: ExamBody = prefix === "j" ? "JAMB" : prefix === "n" ? "NECO" : "WAEC";
  const subjectCode = inferSubjectFromIdentifier(m[2]);
  const examYear = Number(m[3]);
  const questionNumber = Number(m[4]);
  if (!subjectCode || !EXTENDED_DIAGRAM_SUBJECTS.has(subjectCode) || !examYear || !questionNumber) {
    return null;
  }
  return { subjectCode, examBody, examYear, questionNumber };
}

async function readJsonl<T>(filePath: string): Promise<T[]> {
  if (!fsSync.existsSync(filePath)) return [];
  const raw = await fs.readFile(filePath, "utf8");
  const out: T[] = [];
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (t) out.push(JSON.parse(t) as T);
  }
  return out;
}

function looksLikeHtmlRedirectBuffer(buf: Buffer): boolean {
  if (buf.length < 120) return true;
  const head = buf.subarray(0, 96).toString("utf8").trimStart().toLowerCase();
  return (
    head.startsWith("<!doctype") ||
    head.startsWith("<html") ||
    head.startsWith("<head") ||
    head.startsWith("<script")
  );
}

/**
 * Deterministically links historical BIO, GEO, PHY, CHM, and MTH diagrams from `sam-oye/questions`:
 *  1. Direct repo images (`images/*_qus_*.jpg`, `*.png`, `*.webp`, plus loose filename variants) via `raw.githubusercontent.com`.
 *  2. All `*pix_url.txt` and image-URL sidecars across BIO, GEO, PHY, CHM, and MTH with Wayback `2023id_` raw-binary fallback.
 *  3. Deduplicates shared diagrams by URL hash (`vault/assets/{SUBJ}/diag_<hash>.webp`).
 */
export async function linkSamOyeDiagrams(options: { maxWallClockMs?: number } = {}): Promise<{
  questionsLinked: number;
  uniqueWebpsSaved: number;
}> {
  const deadlineMs = Date.now() + (options.maxWallClockMs ?? 150_000);
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "ExamVaultDiagramLinker/3.9",
  };
  if (process.env.GH_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GH_TOKEN}`;
  }

  let treeNodes: Array<{ path: string; type: string; size?: number }> = [];
  try {
    const res = await fetch("https://api.github.com/repos/sam-oye/questions/git/trees/master?recursive=1", {
      headers,
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      console.warn(`[DiagramLinker] Could not fetch sam-oye/questions tree: HTTP ${res.status}`);
      return { questionsLinked: 0, uniqueWebpsSaved: 0 };
    }
    const data = (await res.json()) as { tree?: Array<{ path: string; type: string; size?: number }> };
    treeNodes = data.tree ?? [];
  } catch (err) {
    console.warn("[DiagramLinker] Tree fetch error:", err);
    return { questionsLinked: 0, uniqueWebpsSaved: 0 };
  }

  const mapByKey = new Map<string, DiagramSourceCandidates>();
  const upsertCandidate = (
    subjectCode: string,
    examBody: ExamBody,
    examYear: number,
    questionNumber: number,
    url: string,
    prepend = false
  ) => {
    if (!EXTENDED_DIAGRAM_SUBJECTS.has(subjectCode)) return;
    const key = `${subjectCode}|${examBody}|${examYear}|${questionNumber}`;
    const cur = mapByKey.get(key) ?? {
      subjectCode,
      examBody,
      examYear,
      questionNumber,
      urls: [],
    };
    if (!cur.urls.includes(url)) {
      if (prepend) cur.urls.unshift(url);
      else cur.urls.push(url);
    }
    mapByKey.set(key, cur);
  };

  // 1. Direct raw GitHub image blobs across BIO, GEO, PHY, CHM, and MTH
  for (const node of treeNodes) {
    if (node.type !== "blob") continue;
    if (node.path.startsWith("not needed/")) continue;
    const parsed = parseImageTagName(node.path) ?? (() => {
      const loose = parseLooseImageFilename(node.path);
      return loose ? { ...loose, hasExtension: true } : null;
    })();
    if (!parsed) continue;

    const encoded = node.path
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const rawGhUrl = `https://raw.githubusercontent.com/sam-oye/questions/master/${encoded}`;
    upsertCandidate(
      parsed.subjectCode,
      parsed.examBody,
      parsed.examYear,
      parsed.questionNumber,
      rawGhUrl,
      parsed.hasExtension
    );
  }

  // 2. All `*pix_url.txt` and URL sidecar files across BIO, GEO, PHY, CHM, and MTH
  const sidecarPaths = treeNodes
    .filter(
      (n) =>
        n.type === "blob" &&
        /(?:pix_url|img_url|image_url|diagrams?)\.txt$/i.test(n.path) &&
        (n.size ?? 10) > 4
    )
    .map((n) => n.path);

  const sidecarLimit = pLimit(14);
  await Promise.all(
    sidecarPaths.map((relPath) =>
      sidecarLimit(async () => {
        if (Date.now() >= deadlineMs) return;
        const encoded = relPath
          .split("/")
          .map((s) => encodeURIComponent(s))
          .join("/");
        const txtUrl = `https://raw.githubusercontent.com/sam-oye/questions/master/${encoded}`;
        try {
          const res = await fetch(txtUrl, { signal: AbortSignal.timeout(10_000) });
          if (!res.ok) return;
          const body = await res.text();
          const pairRegex = /\[\s*['"](https?:\/\/[^'"]+)['"]\s*,\s*['"]([a-zA-Z0-9_.-]+)['"]\s*\]/g;
          let pm: RegExpExecArray | null;
          while ((pm = pairRegex.exec(body)) !== null) {
            const srcUrl = pm[1].trim();
            const tagName = pm[2].trim();
            const parsed = parseImageTagName(tagName) ?? (() => {
              const loose = parseLooseImageFilename(tagName);
              return loose ? { ...loose, hasExtension: true } : null;
            })();
            if (!parsed) continue;

            upsertCandidate(parsed.subjectCode, parsed.examBody, parsed.examYear, parsed.questionNumber, srcUrl, false);
            if (/nigerianscholars\.com\//i.test(srcUrl)) {
              upsertCandidate(
                parsed.subjectCode,
                parsed.examBody,
                parsed.examYear,
                parsed.questionNumber,
                `https://web.archive.org/web/2023id_/${srcUrl}`,
                false
              );
            }
          }
        } catch {
          // Ignore malformed sidecar
        }
      })
    )
  );

  if (mapByKey.size === 0) {
    return { questionsLinked: 0, uniqueWebpsSaved: 0 };
  }

  const subjectsToLink = Array.from(new Set(Array.from(mapByKey.values()).map((v) => v.subjectCode)));
  const webpCacheByPrimaryKey = new Map<string, Promise<CachedWebpDiagram | null>>();
  let nsDirectDeadStrikes = 0;
  let uniqueWebpsSaved = 0;
  let questionsLinked = 0;

  const ghImgLimit = pLimit(16);
  const extImgLimit = pLimit(6);

  const resolveOrDownloadWebp = (
    subjectCode: string,
    candidateUrls: string[]
  ): Promise<CachedWebpDiagram | null> => {
    const cacheKey = `${subjectCode}|${candidateUrls[0]}`;
    const existingPromise = webpCacheByPrimaryKey.get(cacheKey);
    if (existingPromise) return existingPromise;

    const isGithubPrimary = candidateUrls[0].includes("raw.githubusercontent.com");
    const limiter = isGithubPrimary ? ghImgLimit : extImgLimit;

    const task = limiter(async (): Promise<CachedWebpDiagram | null> => {
      const hash = crypto.createHash("sha256").update(cacheKey).digest("hex").slice(0, 16);
      const assetDir = path.resolve("vault/assets", subjectCode);
      await fs.mkdir(assetDir, { recursive: true });
      const fileName = `diag_${hash}.webp`;
      const fullPath = path.join(assetDir, fileName);
      const repoPath = `vault/assets/${subjectCode}/${fileName}`;

      if (fsSync.existsSync(fullPath)) {
        try {
          const meta = await sharp(fullPath).metadata();
          if ((meta.width ?? 0) >= 24 && (meta.height ?? 0) >= 24) {
            return {
              repoPath,
              sourceUrl: candidateUrls[0],
              width: meta.width!,
              height: meta.height!,
            };
          }
        } catch {
          // Re-download corrupted file
        }
      }

      if (Date.now() >= deadlineMs) return null;

      for (const url of candidateUrls) {
        if (Date.now() >= deadlineMs) break;
        const isNsDirect = /^https?:\/\/(?:www\.)?nigerianscholars\.com\//i.test(url);
        if (isNsDirect && nsDirectDeadStrikes >= 3) {
          continue;
        }

        try {
          const res = await fetch(url, {
            headers: {
              "User-Agent": "Mozilla/5.0 (compatible; ExamVaultDiagramArchiver/3.9)",
              Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
            },
            signal: AbortSignal.timeout(url.includes("web.archive.org") ? 11_000 : 7_500),
          });
          if (!res.ok) {
            if (isNsDirect) nsDirectDeadStrikes++;
            continue;
          }
          const buf = Buffer.from(await res.arrayBuffer());
          if (looksLikeHtmlRedirectBuffer(buf)) {
            if (isNsDirect) nsDirectDeadStrikes++;
            continue;
          }

          const info = await sharp(buf).webp({ quality: 82, effort: 4 }).toFile(fullPath);
          if ((info.width ?? 0) < 24 || (info.height ?? 0) < 24) {
            await fs.unlink(fullPath).catch(() => {});
            continue;
          }

          uniqueWebpsSaved++;
          return {
            repoPath,
            sourceUrl: url,
            width: info.width,
            height: info.height,
          };
        } catch {
          if (isNsDirect) nsDirectDeadStrikes++;
        }
      }

      return null;
    });

    webpCacheByPrimaryKey.set(cacheKey, task);
    return task;
  };

  for (const subj of subjectsToLink) {
    const appPath = path.resolve("vault/appearances", `${subj}-001.jsonl`);
    const qPath = path.resolve("vault/questions", `${subj}-001.jsonl`);
    if (!fsSync.existsSync(appPath) || !fsSync.existsSync(qPath)) continue;

    const apps = await readJsonl<AppearanceRecord>(appPath);
    const questions = await readJsonl<CanonicalQuestionRecord>(qPath);
    const qById = new Map(questions.map((q) => [q.id, q]));

    const targetDiagByQuestionId = new Map<string, DiagramSourceCandidates>();
    const sortedApps = [...apps].sort((a, b) => {
      const aSam = (a.sourceId ?? "").includes("sam-oye") ? 0 : 1;
      const bSam = (b.sourceId ?? "").includes("sam-oye") ? 0 : 1;
      return aSam - bSam;
    });

    for (const app of sortedApps) {
      if (!app.examYear || !app.questionNumber) continue;
      const key = `${subj}|${app.examBody}|${app.examYear}|${app.questionNumber}`;
      const cand = mapByKey.get(key);
      if (!cand) continue;

      const q = qById.get(app.canonicalQuestionId);
      if (!q || (q.assets && q.assets.length > 0)) continue;
      if (!targetDiagByQuestionId.has(q.id)) {
        targetDiagByQuestionId.set(q.id, cand);
      }
    }

    if (targetDiagByQuestionId.size === 0) continue;

    const entries = Array.from(targetDiagByQuestionId.entries()).sort((a, b) => {
      const aGh = a[1].urls[0].includes("raw.githubusercontent.com") ? 0 : 1;
      const bGh = b[1].urls[0].includes("raw.githubusercontent.com") ? 0 : 1;
      return aGh - bGh;
    });

    let subjModified = false;
    await Promise.all(
      entries.map(async ([qId, cand]) => {
        const webp = await resolveOrDownloadWebp(subj, cand.urls);
        if (!webp) return;

        const q = qById.get(qId);
        if (!q || (q.assets && q.assets.length > 0)) return;

        const assetRec: AssetRecord = {
          id: `ast_${crypto.randomUUID().slice(0, 12)}`,
          canonicalQuestionId: q.id,
          placement: "stem",
          repoPath: webp.repoPath,
          sourceUrl: webp.sourceUrl,
          width: webp.width,
          height: webp.height,
          altText: `${subj} ${cand.examBody} ${cand.examYear} Q${cand.questionNumber} diagram`,
        };
        q.assets = [assetRec];
        subjModified = true;
        questionsLinked++;
      })
    );

    if (subjModified) {
      const serialized = questions.map((q) => JSON.stringify(q)).join("\n") + "\n";
      await fs.writeFile(qPath, serialized, "utf8");
    }
  }

  console.log(
    `[DiagramLinker] Linked ${questionsLinked} canonical question(s) across [${subjectsToLink.join(", ")}] (${uniqueWebpsSaved} new deduplicated WebP diagram files saved).`
  );

  return { questionsLinked, uniqueWebpsSaved };
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve("scripts/link-sam-oye-diagrams.ts");
if (isMainModule) {
  linkSamOyeDiagrams({ maxWallClockMs: 180_000 }).catch((err) => {
    console.error("[DiagramLinker] Failed:", err);
    process.exit(1);
  });
}
