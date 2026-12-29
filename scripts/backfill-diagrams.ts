import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import pLimit from "p-limit";
import { AppearanceRecord, AssetRecord, CanonicalQuestionRecord } from "./lib/types.js";
import { classifyQuestionCapture } from "./audit-capture.js";
import {
  appendSqlStatements,
  buildAssetInsertSql,
  downloadUniqueDiagrams,
  patchCanonicalAssetsInShards,
} from "./lib/git-vault.js";
import { fetchSchoolNgrDetailDiagrams, SCHOOLNGR_BASE } from "./harvesters/schoolngr-classroom.js";
import { USER_AGENT_POOL } from "./lib/http.js";

const TRIED_LEDGER_PATH = path.resolve("vault/ledger/diagram-backfill-tried.json");

async function loadTriedSet(): Promise<Set<string>> {
  try {
    const arr = JSON.parse(await fs.readFile(TRIED_LEDGER_PATH, "utf8")) as string[];
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

async function saveTriedSet(tried: Set<string>): Promise<void> {
  await fs.mkdir(path.dirname(TRIED_LEDGER_PATH), { recursive: true });
  await fs.writeFile(TRIED_LEDGER_PATH, JSON.stringify(Array.from(tried).sort(), null, 2) + "\n", "utf8");
}

function buildSchoolNgrDetailUrlFromSourceId(sourceId: string): string | null {
  if (!sourceId.startsWith("schoolngr:")) return null;
  const parts = sourceId.split(":");
  if (parts.length < 3) return null;
  const qId = parts[parts.length - 1];
  if (!/^\d+$/.test(qId)) return null;
  const slug = parts.slice(1, -1).join(":");
  // Post-UTME streams use `post-utme/<subj>`; SchoolNGR resolves `/classroom/<subj>/<id>`
  const cleanSlug = slug.replace(/^post-utme\//, "");
  return `${SCHOOLNGR_BASE}/classroom/${cleanSlug}/${qId}`;
}

export async function backfillMissingSchoolNgrDiagrams(options: {
  maxQuestions?: number;
  concurrency?: number;
  deadlineEpochMs?: number;
} = {}): Promise<{
  candidatesTotal: number;
  attempted: number;
  recoveredQuestions: number;
  assetsDownloaded: number;
  hasMoreWork: boolean;
}> {
  const maxQuestions = options.maxQuestions ?? 350;
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 6));
  const deadlineEpochMs = options.deadlineEpochMs ?? Date.now() + 20 * 60 * 1000;
  const ua = USER_AGENT_POOL[Math.floor(Date.now() / 60_000) % USER_AGENT_POOL.length];

  const tried = await loadTriedSet();
  const knownPassages = new Set<string>();
  const missingById = new Map<string, string>(); // canonicalId -> subjectCode

  const qDir = path.resolve("vault/questions");
  if (fsSync.existsSync(qDir)) {
    for (const f of (await fs.readdir(qDir)).filter((x) => x.endsWith(".jsonl"))) {
      const raw = await fs.readFile(path.join(qDir, f), "utf8");
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        const q = JSON.parse(line) as CanonicalQuestionRecord;
        if (classifyQuestionCapture(q, knownPassages) === "missing_diagram") {
          missingById.set(q.id, q.subjectCode);
        }
      }
    }
  }

  if (missingById.size === 0) {
    return { candidatesTotal: 0, attempted: 0, recoveredQuestions: 0, assetsDownloaded: 0, hasMoreWork: false };
  }

  // Find SchoolNGR detail URLs for missing-diagram canonical questions
  const targets: Array<{ canonicalId: string; subjectCode: string; detailUrl: string }> = [];
  const seenCanonical = new Set<string>();

  const aDir = path.resolve("vault/appearances");
  if (fsSync.existsSync(aDir)) {
    for (const f of (await fs.readdir(aDir)).filter((x) => x.endsWith(".jsonl"))) {
      const raw = await fs.readFile(path.join(aDir, f), "utf8");
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        const app = JSON.parse(line) as AppearanceRecord;
        const subjectCode = missingById.get(app.canonicalQuestionId);
        if (!subjectCode || seenCanonical.has(app.canonicalQuestionId) || tried.has(app.canonicalQuestionId)) {
          continue;
        }
        const detailUrl = buildSchoolNgrDetailUrlFromSourceId(String(app.sourceId ?? ""));
        if (detailUrl) {
          seenCanonical.add(app.canonicalQuestionId);
          targets.push({ canonicalId: app.canonicalQuestionId, subjectCode, detailUrl });
        }
      }
    }
  }

  const batch = targets.slice(0, maxQuestions);
  const hasMoreWork = targets.length > batch.length;
  if (batch.length === 0) {
    return { candidatesTotal: targets.length, attempted: 0, recoveredQuestions: 0, assetsDownloaded: 0, hasMoreWork: false };
  }

  console.log(
    `[DiagramBackfill] Recovering up to ${batch.length}/${targets.length} SchoolNGR missing-diagram question(s)...`
  );

  const limit = pLimit(concurrency);
  const patchesBySubj = new Map<string, Map<string, AssetRecord[]>>();
  const sqlStmts: string[] = [];
  let attempted = 0;
  let recoveredQuestions = 0;
  let assetsDownloaded = 0;

  await Promise.all(
    batch.map((t) =>
      limit(async () => {
        if (Date.now() >= deadlineEpochMs) return;
        attempted++;
        const imgUrls = await fetchSchoolNgrDetailDiagrams(t.detailUrl, ua);
        tried.add(t.canonicalId);
        if (imgUrls.length === 0) return;

        const assets = await downloadUniqueDiagrams(imgUrls, t.subjectCode, t.canonicalId, 4);
        if (assets.length > 0) {
          recoveredQuestions++;
          assetsDownloaded += assets.length;
          let subjPatch = patchesBySubj.get(t.subjectCode);
          if (!subjPatch) {
            subjPatch = new Map();
            patchesBySubj.set(t.subjectCode, subjPatch);
          }
          subjPatch.set(t.canonicalId, assets);
          for (const a of assets) {
            sqlStmts.push(buildAssetInsertSql(a));
          }
        }
      })
    )
  );

  for (const [subj, patchMap] of patchesBySubj) {
    await patchCanonicalAssetsInShards(subj, patchMap);
  }
  await appendSqlStatements(sqlStmts);
  await saveTriedSet(tried);

  console.log(
    `[DiagramBackfill] Done: attempted=${attempted}, recovered=${recoveredQuestions} question(s), downloaded=${assetsDownloaded} WebP diagram(s), remaining=${Math.max(0, targets.length - attempted)}`
  );

  return { candidatesTotal: targets.length, attempted, recoveredQuestions, assetsDownloaded, hasMoreWork };
}

// Allow direct standalone CLI execution: `npx tsx scripts/backfill-diagrams.ts --max 500`
const isDirectMain =
  typeof process !== "undefined" &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isDirectMain) {
  const maxIdx = process.argv.indexOf("--max");
  const maxQ = maxIdx !== -1 && process.argv[maxIdx + 1] ? Number(process.argv[maxIdx + 1]) || 400 : 400;
  backfillMissingSchoolNgrDiagrams({ maxQuestions: maxQ })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
