import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import pLimit from "p-limit";
import sharp from "sharp";
import { AppearanceRecord, AssetRecord, CanonicalQuestionRecord } from "./lib/types.js";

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

/**
 * Deterministically links all `VicThagOd/Campus-Guide` `public/assets/jamb/<uuid>.*`
 * diagrams to their matching canonical questions via `gh:CampusGuide:<subj>:<uuid>`
 * appearance sourceIds, converting each image to deduplicated WebP under `vault/assets/{SUBJ}/`.
 */
export async function linkCampusGuideDiagrams(options: { maxWallClockMs?: number } = {}): Promise<{
  questionsLinked: number;
  uniqueWebpsSaved: number;
}> {
  const deadlineMs = Date.now() + (options.maxWallClockMs ?? 180_000);
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "ExamVaultDiagramLinker/3.9",
  };
  if (process.env.GH_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GH_TOKEN}`;
  }

  let treeNodes: Array<{ path: string; type: string }> = [];
  try {
    const res = await fetch(
      "https://api.github.com/repos/VicThagOd/Campus-Guide/git/trees/main?recursive=1",
      { headers, signal: AbortSignal.timeout(20_000) }
    );
    if (!res.ok) {
      console.warn(`[CampusGuideLinker] Could not fetch tree: HTTP ${res.status}`);
      return { questionsLinked: 0, uniqueWebpsSaved: 0 };
    }
    const data = (await res.json()) as { tree?: Array<{ path: string; type: string }> };
    treeNodes = data.tree ?? [];
  } catch (err) {
    console.warn("[CampusGuideLinker] Tree fetch error:", err);
    return { questionsLinked: 0, uniqueWebpsSaved: 0 };
  }

  const imgPathByUuid = new Map<string, string>();
  for (const node of treeNodes) {
    if (node.type !== "blob") continue;
    const m = node.path.match(/^public\/assets\/jamb\/([^/]+)\.(jpg|jpeg|png|gif|webp)$/i);
    if (!m) continue;
    imgPathByUuid.set(m[1].toLowerCase(), node.path);
  }

  if (imgPathByUuid.size === 0) {
    return { questionsLinked: 0, uniqueWebpsSaved: 0 };
  }

  const appDir = path.resolve("vault/appearances");
  const qDir = path.resolve("vault/questions");
  const files = (await fs.readdir(qDir)).filter((f) => f.endsWith(".jsonl")).sort();

  const limit = pLimit(16);
  let questionsLinked = 0;
  let uniqueWebpsSaved = 0;

  for (const file of files) {
    const subj = file.replace(/-\d{3}\.jsonl$/, "");
    const qPath = path.join(qDir, file);
    const appPath = path.join(appDir, file);
    if (!fsSync.existsSync(appPath)) continue;

    const apps = await readJsonl<AppearanceRecord>(appPath);
    const questions = await readJsonl<CanonicalQuestionRecord>(qPath);
    const qById = new Map(questions.map((q) => [q.id, q]));

    const targets = new Map<string, { uuid: string; relPath: string; examYear: number; questionNumber: number }>();
    for (const app of apps) {
      const sid = app.sourceId ?? "";
      if (!sid.startsWith("gh:CampusGuide:")) continue;
      const uuid = sid.split(":").pop()?.toLowerCase() ?? "";
      const relPath = imgPathByUuid.get(uuid);
      if (!relPath) continue;

      const q = qById.get(app.canonicalQuestionId);
      if (!q) continue;
      const hasValidAsset = (q.assets ?? []).some(
        (a) => a.repoPath && fsSync.existsSync(path.resolve(a.repoPath))
      );
      if (hasValidAsset) continue;
      if (!targets.has(q.id)) {
        targets.set(q.id, {
          uuid,
          relPath,
          examYear: app.examYear,
          questionNumber: app.questionNumber,
        });
      }
    }

    if (targets.size === 0) continue;

    const assetDir = path.resolve("vault/assets", subj);
    await fs.mkdir(assetDir, { recursive: true });
    let modified = false;

    await Promise.all(
      Array.from(targets.entries()).map(([qId, info]) =>
        limit(async () => {
          if (Date.now() >= deadlineMs) return;
          const rawUrl = `https://raw.githubusercontent.com/VicThagOd/Campus-Guide/main/${info.relPath}`;
          const hash = crypto
            .createHash("sha256")
            .update(`${subj}|${rawUrl}`)
            .digest("hex")
            .slice(0, 16);
          const fileName = `diag_${hash}.webp`;
          const fullPath = path.join(assetDir, fileName);
          const repoPath = `vault/assets/${subj}/${fileName}`;

          let width = 0;
          let height = 0;

          if (fsSync.existsSync(fullPath)) {
            try {
              const meta = await sharp(fullPath).metadata();
              if ((meta.width ?? 0) >= 24 && (meta.height ?? 0) >= 24) {
                width = meta.width!;
                height = meta.height!;
              }
            } catch {
              // re-download
            }
          }

          if (!width || !height) {
            try {
              const res = await fetch(rawUrl, { signal: AbortSignal.timeout(12_000) });
              if (!res.ok) return;
              const buf = Buffer.from(await res.arrayBuffer());
              if (buf.length < 120) return;
              const out = await sharp(buf).webp({ quality: 82, effort: 4 }).toFile(fullPath);
              if ((out.width ?? 0) < 24 || (out.height ?? 0) < 24) {
                await fs.unlink(fullPath).catch(() => {});
                return;
              }
              width = out.width;
              height = out.height;
              uniqueWebpsSaved++;
            } catch {
              return;
            }
          }

          const q = qById.get(qId);
          if (!q) return;
          const assetRec: AssetRecord = {
            id: `ast_${crypto.randomUUID().slice(0, 12)}`,
            canonicalQuestionId: q.id,
            placement: "stem",
            repoPath,
            sourceUrl: rawUrl,
            width,
            height,
            altText: `${subj} JAMB ${info.examYear || ""} Q${info.questionNumber || ""} diagram`.replace(/\s+/g, " ").trim(),
          };
          q.assets = [assetRec];
          modified = true;
          questionsLinked++;
        })
      )
    );

    if (modified) {
      await fs.writeFile(qPath, questions.map((q) => JSON.stringify(q)).join("\n") + "\n", "utf8");
    }
  }

  console.log(
    `[CampusGuideLinker] Linked ${questionsLinked} canonical question(s) (${uniqueWebpsSaved} new WebP diagrams saved).`
  );
  return { questionsLinked, uniqueWebpsSaved };
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve("scripts/link-campusguide-diagrams.ts");
if (isMainModule) {
  linkCampusGuideDiagrams().catch((err) => {
    console.error("[CampusGuideLinker] Failed:", err);
    process.exit(1);
  });
}
