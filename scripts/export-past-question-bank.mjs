#!/usr/bin/env node
/**
 * Deterministic exporter for the Nigerian exam subset of the vault.
 *
 * - Streams vault/appearances + vault/questions (never loads the vault into memory at once)
 * - Includes canonical questions with at least one Nigerian exam appearance
 * - Embeds only the Nigerian appearances on each exported question
 * - Copies referenced diagram WebP assets into <out>/diagrams/
 * - Writes valid JSON array shards under <out>/questions/ so every file stays <100 MB
 */

import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import * as readline from "node:readline";

const EXAM_BODIES = ["JAMB", "WAEC", "NECO", "POST_UTME", "JUPEB", "IJMB", "NABTEB", "NCEE", "BECE"];
const EXAM_SET = new Set(EXAM_BODIES);
const MAX_SHARD_BYTES = 30 * 1024 * 1024;

function parseArgs(argv) {
  const out = {
    out: "past-question-bank",
    branch: process.env.EXPORT_BRANCH || "past-question-bank",
    releaseTag: process.env.RELEASE_TAG || "past-question-bank",
    repo: process.env.GITHUB_REPOSITORY || "paulomobude-cell/exam-vault-pipeline",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") out.out = argv[++i];
    else if (a === "--branch") out.branch = argv[++i];
    else if (a === "--release-tag") out.releaseTag = argv[++i];
    else if (a === "--repo") out.repo = argv[++i];
  }
  return out;
}

async function forEachJsonlFile(filePath, onRecord) {
  const input = fsSync.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let count = 0;
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      await onRecord(JSON.parse(trimmed));
      count++;
    }
  } finally {
    rl.close();
    input.destroy();
  }
  return count;
}

async function listJsonl(dir) {
  if (!fsSync.existsSync(dir)) return [];
  return (await fs.readdir(dir))
    .filter((f) => f.endsWith(".jsonl"))
    .sort()
    .map((f) => path.join(dir, f));
}

function nowIso() {
  return new Date().toISOString();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();
  const outDir = path.resolve(args.out);
  const rawBase = `https://raw.githubusercontent.com/${args.repo}/${args.branch}/${path.basename(outDir)}/`;
  const branchTreeUrl = `https://github.com/${args.repo}/tree/${args.branch}/${path.basename(outDir)}`;
  const releaseAssetUrl = `https://github.com/${args.repo}/releases/download/${args.releaseTag}/past-question-bank.zip`;
  const releasePageUrl = `https://github.com/${args.repo}/releases/tag/${args.releaseTag}`;

  console.log(`[Export] repo=${args.repo} branch=${args.branch} out=${args.out}`);
  await fs.rm(outDir, { recursive: true, force: true });
  await fs.mkdir(path.join(outDir, "questions"), { recursive: true });
  await fs.mkdir(path.join(outDir, "diagrams"), { recursive: true });

  // 1) Collect only Nigerian exam appearances, grouped by canonical question id.
  const ngAppearancesByCanonical = new Map();
  const appearancesByExam = Object.fromEntries(EXAM_BODIES.map((b) => [b, 0]));
  let scannedAppearances = 0;
  let nigerianAppearances = 0;

  const appearanceFiles = await listJsonl(path.resolve("vault/appearances"));
  for (const file of appearanceFiles) {
    const fileCount = await forEachJsonlFile(file, (ap) => {
      scannedAppearances++;
      if (!ap || !EXAM_SET.has(ap.examBody)) return;
      const id = ap.canonicalQuestionId;
      if (!id) return;
      nigerianAppearances++;
      appearancesByExam[ap.examBody] = (appearancesByExam[ap.examBody] ?? 0) + 1;
      const arr = ngAppearancesByCanonical.get(id);
      if (arr) arr.push(ap);
      else ngAppearancesByCanonical.set(id, [ap]);
    });
    console.log(
      `[Export] appearances ${path.basename(file)}: ${fileCount} scanned, ${nigerianAppearances.toLocaleString()} Nigerian total, ${ngAppearancesByCanonical.size.toLocaleString()} canonical ids`
    );
  }

  // 2) Stream canonical questions, join Nigerian appearances, copy diagrams, and write shards.
  const subjectCounts = new Map();
  const canonicalByExam = Object.fromEntries(EXAM_BODIES.map((b) => [b, 0]));
  let totalQuestions = 0;
  let diagramFilesCopied = 0;
  let diagramBytesCopied = 0;
  let missingDiagramRefs = 0;
  const copiedAssetRelPaths = new Set();
  const shards = [];
  let shardRecords = [];
  let shardBytes = 2; // []
  let currentShardExamCounts = Object.fromEntries(EXAM_BODIES.map((b) => [b, 0]));

  const flushShard = async () => {
    if (shardRecords.length === 0) return;
    const idx = shards.length + 1;
    const relPath = `questions/past-question-bank-${String(idx).padStart(3, "0")}.json`;
    const absPath = path.join(outDir, relPath);
    const buf = Buffer.from(JSON.stringify(shardRecords), "utf8");
    await fs.writeFile(absPath, buf);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    const shard = {
      index: idx,
      path: relPath,
      url: `${rawBase}${relPath}`,
      count: shardRecords.length,
      bytes: buf.length,
      sha256,
      examBodyCounts: Object.fromEntries(
        EXAM_BODIES.filter((b) => currentShardExamCounts[b] > 0).map((b) => [b, currentShardExamCounts[b]])
      ),
    };
    shards.push(shard);
    console.log(
      `[Export] wrote ${relPath}: ${shard.count.toLocaleString()} Qs, ${(buf.length / 1048576).toFixed(1)} MB, sha256 ${sha256.slice(0, 12)}… (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`
    );
    shardRecords = [];
    shardBytes = 2;
    currentShardExamCounts = Object.fromEntries(EXAM_BODIES.map((b) => [b, 0]));
  };

  const questionFiles = await listJsonl(path.resolve("vault/questions"));
  for (const file of questionFiles) {
    let fileMatched = 0;
    let fileScanned = 0;
    await forEachJsonlFile(file, async (q) => {
      fileScanned++;
      const apps = ngAppearancesByCanonical.get(q.id);
      if (!apps || apps.length === 0) return;
      ngAppearancesByCanonical.delete(q.id);
      fileMatched++;

      const examBodiesSet = new Set();
      const yearsSet = new Set();
      for (const ap of apps) {
        examBodiesSet.add(ap.examBody);
        const y = Number(ap.examYear);
        if (Number.isFinite(y) && y > 0) yearsSet.add(y);
      }
      const examBodies = EXAM_BODIES.filter((b) => examBodiesSet.has(b));
      const examYears = Array.from(yearsSet).sort((a, b) => a - b);

      const exportedAssets = [];
      for (const asset of q.assets ?? []) {
        const originalRepoPath = String(asset?.repoPath ?? "");
        const outAsset = { ...asset, sourceRepoPath: originalRepoPath || null };
        if (originalRepoPath.startsWith("vault/assets/")) {
          const rel = originalRepoPath.slice("vault/assets/".length);
          const safeRel = rel.replace(/^\/+/, "");
          const srcPath = path.join(path.resolve("vault/assets"), safeRel);
          if (
            safeRel &&
            !safeRel.split("/").includes("..") &&
            fsSync.existsSync(srcPath) &&
            fsSync.statSync(srcPath).isFile()
          ) {
            const destPath = path.join(outDir, "diagrams", safeRel);
            await fs.mkdir(path.dirname(destPath), { recursive: true });
            if (!copiedAssetRelPaths.has(safeRel)) {
              const stat = fsSync.statSync(srcPath);
              await fs.copyFile(srcPath, destPath);
              copiedAssetRelPaths.add(safeRel);
              diagramFilesCopied++;
              diagramBytesCopied += stat.size;
            }
            outAsset.repoPath = `diagrams/${safeRel}`;
          } else {
            outAsset.repoPath = null;
            outAsset.missingDiagramFile = true;
            missingDiagramRefs++;
          }
        } else if (originalRepoPath) {
          outAsset.repoPath = originalRepoPath;
        } else {
          outAsset.repoPath = null;
        }
        exportedAssets.push(outAsset);
      }

      const rec = {
        ...q,
        assets: exportedAssets,
        examBodies,
        examYears,
        appearances: apps,
      };

      totalQuestions++;
      for (const body of examBodies) {
        canonicalByExam[body] = (canonicalByExam[body] ?? 0) + 1;
        currentShardExamCounts[body] = (currentShardExamCounts[body] ?? 0) + 1;
      }
      const subj = subjectCounts.get(q.subjectCode) ?? { canonicalQuestions: 0, appearances: 0 };
      subj.canonicalQuestions++;
      subj.appearances += apps.length;
      subjectCounts.set(q.subjectCode, subj);

      const recBytes = Buffer.byteLength(JSON.stringify(rec), "utf8");
      if (shardRecords.length > 0 && shardBytes + recBytes + 2 > MAX_SHARD_BYTES) {
        await flushShard();
      }
      shardRecords.push(rec);
      shardBytes += recBytes + 2;
    });
    console.log(
      `[Export] questions ${path.basename(file)}: ${fileMatched.toLocaleString()}/${fileScanned.toLocaleString()} matched, total ${totalQuestions.toLocaleString()} Qs, ${shards.length} shard(s) written`
    );
  }
  await flushShard();

  const missingCanonicalQuestions = ngAppearancesByCanonical.size;
  if (missingCanonicalQuestions > 0) {
    console.warn(`[Export] warning: ${missingCanonicalQuestions} appearance canonical ids had no matching question row`);
  }

  const totalShardBytes = shards.reduce((a, s) => a + s.bytes, 0);
  const manifest = {
    name: "Past Question Bank",
    description:
      "Nigerian exam past questions extracted deterministically from Exam Vault: canonical questions, options, published answers/explanations, Nigerian exam appearances, and diagram assets. No AI-generated content.",
    generatedAt: nowIso(),
    source: {
      repository: args.repo,
      commit: process.env.GITHUB_SHA || null,
      branch: args.branch,
      releaseTag: args.releaseTag,
    },
    filter: {
      examBodies: EXAM_BODIES,
      policy:
        "Include every canonical question with at least one appearance in examBodies; only those Nigerian appearances are embedded on each record.",
    },
    totals: {
      canonicalQuestions: totalQuestions,
      appearances: nigerianAppearances,
      scannedAppearances,
      byExamBody: Object.fromEntries(
        EXAM_BODIES.map((b) => [b, { canonicalQuestions: canonicalByExam[b] ?? 0, appearances: appearancesByExam[b] ?? 0 }])
      ),
      bySubject: Object.fromEntries(
        Array.from(subjectCounts.entries())
          .sort((a, b) => b[1].canonicalQuestions - a[1].canonicalQuestions)
          .map(([k, v]) => [k, v])
      ),
      questionShards: shards.length,
      questionShardBytes: totalShardBytes,
      diagramFiles: diagramFilesCopied,
      diagramBytes: diagramBytesCopied,
      missingDiagramRefs,
      missingCanonicalQuestions,
    },
    files: {
      questionShardsDirectory: "questions/",
      diagramsDirectory: "diagrams/",
      manifest: "manifest.json",
    },
    links: {
      rawBase,
      manifest: `${rawBase}manifest.json`,
      githubTree: branchTreeUrl,
      releaseBundle: releaseAssetUrl,
      releasePage: releasePageUrl,
    },
    recordSchemaNotes: {
      canonicalQuestion: "All canonical question fields from the vault, plus examBodies, examYears, and appearances.",
      appearances: "Only appearances whose examBody is in filter.examBodies.",
      assets:
        "Each diagram asset keeps its metadata; repoPath is relative to the past-question-bank/ export root (e.g. diagrams/ENG/file.webp) and sourceRepoPath is its original vault path. Missing files have repoPath=null and missingDiagramFile=true.",
      options: "Array of { key, textMd }.",
      verifiedAnswer: "Published answer key string or empty string when the source had no key.",
    },
    shards,
  };

  const manifestText = JSON.stringify(manifest, null, 2) + "\n";
  await fs.writeFile(path.join(outDir, "manifest.json"), manifestText, "utf8");

  const readme = `# Past Question Bank — Nigerian Exams

Deterministic export from [${args.repo}](https://github.com/${args.repo}) at \`${process.env.GITHUB_SHA || "local"}\`.

## Quick access

- **Compressed single download (GitHub Release):** ${releaseAssetUrl}
- **Manifest (direct JSON):** ${rawBase}manifest.json
- **Browse GitHub branch folder:** ${branchTreeUrl}
- **Release page:** ${releasePageUrl}

## What is included

- **${totalQuestions.toLocaleString()}** canonical questions
- **${nigerianAppearances.toLocaleString()}** exam appearances
- Exam bodies: ${EXAM_BODIES.join(", ")}
- **${diagramFilesCopied.toLocaleString()}** diagram assets (WebP) in \`diagrams/\`

Each JSON shard in \`questions/\` is a JSON array of question records. Every record embeds its Nigerian \`appearances\`, \`examBodies\`, \`examYears\`, and \`assets\` (diagram paths relative to this folder, e.g. \`diagrams/ENG/file.webp\`). See \`manifest.json\` for per-shard direct links, byte sizes, SHA-256 hashes, and exam-body breakdowns.

## Shards

${shards.map((s) => `- [\`${s.path}\`](${s.url}) — ${s.count.toLocaleString()} questions, ${(s.bytes / 1048576).toFixed(1)} MB`).join("\n")}

> Zero-AI note: this export only reformats and filters published vault records; it does not generate, fabricate, or infer questions or answers.
`;
  await fs.writeFile(path.join(outDir, "README.md"), readme, "utf8");
  await fs.writeFile(
    path.join(outDir, ".export-summary.json"),
    JSON.stringify(
      {
        generatedAt: manifest.generatedAt,
        totalQuestions,
        nigerianAppearances,
        diagramFilesCopied,
        diagramBytesCopied,
        missingDiagramRefs,
        missingCanonicalQuestions,
        shards: shards.length,
        totalShardBytes,
        byExamBody: manifest.totals.byExamBody,
        elapsedSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  console.log(
    `[Export] DONE in ${((Date.now() - startedAt) / 1000).toFixed(1)}s: ${totalQuestions.toLocaleString()} canonical Qs, ${nigerianAppearances.toLocaleString()} appearances, ${shards.length} shards (${(totalShardBytes / 1048576).toFixed(1)} MB), ${diagramFilesCopied.toLocaleString()} diagrams (${(diagramBytesCopied / 1048576).toFixed(1)} MB), missingDiagramRefs=${missingDiagramRefs}, missingCanonical=${missingCanonicalQuestions}`
  );
  console.log(
    "[Export] totals: " +
      JSON.stringify({ byExamBody: manifest.totals.byExamBody, bySubjectTop: Object.entries(manifest.totals.bySubject).slice(0, 12) })
  );
}

main().catch((err) => {
  console.error("[Export] FAILED:", err);
  process.exit(1);
});
