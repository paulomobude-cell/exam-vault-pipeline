import fs from "node:fs/promises";
import crypto from "node:crypto";
import { appendRunHistory, VaultIngestor } from "./lib/git-vault.js";
import { harvestGithubDatasets } from "./harvesters/github-repos.js";
import { harvestPublicClassroom } from "./harvesters/public-classroom.js";
import { harvestInboxJsonDumps } from "./harvesters/inbox-files.js";
import { buildAndWritePublicTelemetry } from "./3-build-telemetry.js";

const MAX_RUNTIME_MINUTES = Number(process.env.MAX_RUNTIME_MINUTES ?? "270");

function getArg(flag: string, fallback = ""): string {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

async function setGithubOutput(key: string, value: string) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (outPath) {
    await fs.appendFile(outPath, `${key}=${value}\n`, "utf8");
  }
}

async function main() {
  const deadlineEpochMs = Date.now() + MAX_RUNTIME_MINUTES * 60 * 1000;
  const sourceMode = getArg("--source", "all"); // 'all' | 'github-datasets' | 'public-classroom' | 'inbox'
  const subjectFilter = getArg("--subject", "");
  const maxPages = Number(getArg("--maxPages", "120")) || 120;

  const runId = process.env.GITHUB_RUN_ID
    ? `gh_${process.env.GITHUB_RUN_ID}_${process.env.GITHUB_RUN_ATTEMPT ?? "1"}`
    : `local_${crypto.randomUUID().slice(0, 8)}`;

  const ingestor = new VaultIngestor();

  let itemsFetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let needsContinuation = false;

  try {
    if (sourceMode === "all" || sourceMode === "inbox") {
      const s = await harvestInboxJsonDumps(ingestor);
      itemsFetched += s.fetched;
      newCanonical += s.newCanonical;
      clonesLinked += s.clonesLinked;
      keyConflicts += s.keyConflicts;
    }

    if (sourceMode === "all" || sourceMode === "github-datasets") {
      const s = await harvestGithubDatasets(ingestor);
      itemsFetched += s.fetched;
      newCanonical += s.newCanonical;
      clonesLinked += s.clonesLinked;
      keyConflicts += s.keyConflicts;
    }

    if (sourceMode === "all" || sourceMode === "public-classroom") {
      const s = await harvestPublicClassroom(ingestor, {
        subjectFilter: subjectFilter || undefined,
        maxPagesThisRun: maxPages,
        deadlineEpochMs,
      });
      itemsFetched += s.fetched;
      newCanonical += s.newCanonical;
      clonesLinked += s.clonesLinked;
      keyConflicts += s.keyConflicts;
      needsContinuation = s.hasMoreWork;
    }

    await appendRunHistory({
      runId,
      source: sourceMode,
      itemsFetched,
      newCanonical,
      clonesLinked,
      keyConflicts,
      status: needsContinuation ? "continuing" : "completed",
      timestamp: new Date().toISOString(),
    });

    const telemetry = await buildAndWritePublicTelemetry(
      needsContinuation ? "continuing" : "healthy",
      sourceMode
    );

    await setGithubOutput("needs_continuation", needsContinuation ? "true" : "false");
    console.log(
      `[Done] Harvested ${itemsFetched} items (+${newCanonical} canonical, ${clonesLinked} clones). Vault total: ${telemetry.totals.canonicalQuestions}`
    );
  } catch (err: any) {
    await appendRunHistory({
      runId,
      source: sourceMode,
      itemsFetched,
      newCanonical,
      clonesLinked,
      keyConflicts,
      status: "failed",
      errorMessage: String(err?.message ?? err),
      timestamp: new Date().toISOString(),
    });
    await buildAndWritePublicTelemetry("degraded", sourceMode);
    throw err;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
