import fs from "node:fs/promises";
import crypto from "node:crypto";
import { appendRunHistory, loadCursors, VaultIngestor } from "./lib/git-vault.js";
import { closeSharedBrowser, ensureProxyPoolReady, loadRuntimeConfigSync } from "./lib/http.js";
import { harvestGithubDatasets } from "./harvesters/github-repos.js";
import { harvestHuggingFaceDatasets } from "./harvesters/huggingface-datasets.js";
import { harvestGlobalExams } from "./harvesters/global-exams.js";
import { harvestSmartestNg } from "./harvesters/smartest-ng.js";
import { harvestKuulchatWassce } from "./harvesters/kuulchat-wassce.js";
import { harvestGhLearnerWassce } from "./harvesters/ghlearner-wassce.js";
import { harvestAcadmateNg } from "./harvesters/acadmate-ng.js";
import { closeNgQbanksBrowser, harvestNgQbanks } from "./harvesters/ng-qbanks.js";
import { harvestSchoolNgrClassroom } from "./harvesters/schoolngr-classroom.js";
import { harvestWaecElearning } from "./harvesters/waec-elearning.js";
import { harvestWaybackArchive } from "./harvesters/wayback-archive.js";
import { harvestWpExamPortals } from "./harvesters/wp-exam-portals.js";
import { harvestMySchoolGist } from "./harvesters/myschoolgist.js";
import { harvestPublicClassroom } from "./harvesters/public-classroom.js";
import { harvestPassnownow } from "./harvesters/passnownow.js";
import { harvestAssurePortal } from "./harvesters/assure-ng.js";
import { harvestInboxJsonDumps } from "./harvesters/inbox-files.js";
import { buildAndWritePublicTelemetry } from "./3-build-telemetry.js";
import { runCaptureAudit } from "./audit-capture.js";
import { backfillMissingSchoolNgrDiagrams } from "./backfill-diagrams.js";
import { isCursorCircuitPaused, isCursorRunnable } from "./lib/cursor-state.js";

const MAX_RUNTIME_MINUTES = Number(process.env.MAX_RUNTIME_MINUTES ?? "50");
const STRICT_WAF_SOURCES = new Set(["assure", "myschoolgist", "public-classroom"]);
const DIRECT_OPEN_SOURCES = new Set([
  "inbox",
  "github-datasets",
  "huggingface-datasets",
  "global-exams",
  "smartest-ng",
  "kuulchat-wassce",
  "ghlearner-wassce",
  "acadmate-ng",
  "ng-qbanks",
  "schoolngr",
  "public-classroom",
  "wp-portals",
]);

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
  const runtimeCfg = loadRuntimeConfigSync();
  const deadlineEpochMs = Date.now() + MAX_RUNTIME_MINUTES * 60 * 1000;
  const sourceMode = getArg("--source", "all");
  const subjectFilter = getArg("--subject", "");
  const explicitMaxPages = getArg("--maxPages", "");
  const maxPages = explicitMaxPages
    ? Number(explicitMaxPages) || runtimeCfg.maxPagesPerAdapter
    : runtimeCfg.maxPagesPerAdapter;

  const runId = process.env.GITHUB_RUN_ID
    ? `gh_${process.env.GITHUB_RUN_ID}_${process.env.GITHUB_RUN_ATTEMPT ?? "1"}`
    : `local_${crypto.randomUUID().slice(0, 8)}`;

  const initialCursors = await loadCursors();
  const hasActiveStrictWafCursor = initialCursors.some(
    (c) => STRICT_WAF_SOURCES.has(c.source) && c.status === "active"
  );
  if (hasActiveStrictWafCursor && !DIRECT_OPEN_SOURCES.has(sourceMode)) {
    await ensureProxyPoolReady();
  }

  const ingestor = new VaultIngestor();

  let itemsFetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let needsContinuation = false;

  const adaptersToRun = sourceMode === "all" ? runtimeCfg.adapterPriorityOrder : [sourceMode];

  try {
    for (const adapter of adaptersToRun) {
      if (Date.now() >= deadlineEpochMs) {
        needsContinuation = true;
        break;
      }

      if (adapter === "inbox") {
        const s = await harvestInboxJsonDumps(ingestor);
        itemsFetched += s.fetched;
        newCanonical += s.newCanonical;
        clonesLinked += s.clonesLinked;
        keyConflicts += s.keyConflicts;
      } else if (adapter === "huggingface-datasets") {
        const s = await harvestHuggingFaceDatasets(ingestor, {
          sliceSize: 3000,
          maxSlicesThisRun: explicitMaxPages ? Math.max(1, maxPages) : 12,
          deadlineEpochMs,
        });
        itemsFetched += s.fetched;
        newCanonical += s.newCanonical;
        clonesLinked += s.clonesLinked;
        keyConflicts += s.keyConflicts;
        if (s.hasMoreWork) needsContinuation = true;
      } else if (adapter === "global-exams") {
        const s = await harvestGlobalExams(ingestor, {
          sliceSize: 5000,
          maxRowsThisRun: explicitMaxPages ? Math.max(5000, maxPages * 500) : 55_000,
          deadlineEpochMs,
        });
        itemsFetched += s.fetched;
        newCanonical += s.newCanonical;
        clonesLinked += s.clonesLinked;
        keyConflicts += s.keyConflicts;
        if (s.hasMoreWork) needsContinuation = true;
      } else if (adapter === "smartest-ng") {
        const s = await harvestSmartestNg(ingestor, {
          maxPapersThisRun: explicitMaxPages ? maxPages : 120,
          concurrency: 4,
          deadlineEpochMs,
        });
        itemsFetched += s.fetched;
        newCanonical += s.newCanonical;
        clonesLinked += s.clonesLinked;
        keyConflicts += s.keyConflicts;
        if (s.hasMoreWork) needsContinuation = true;
      } else if (adapter === "kuulchat-wassce") {
        const s = await harvestKuulchatWassce(ingestor, {
          maxPapersThisRun: explicitMaxPages ? maxPages : 80,
          concurrency: 3,
          deadlineEpochMs,
        });
        itemsFetched += s.fetched;
        newCanonical += s.newCanonical;
        clonesLinked += s.clonesLinked;
        keyConflicts += s.keyConflicts;
        if (s.hasMoreWork) needsContinuation = true;
      } else if (adapter === "ghlearner-wassce") {
        const s = await harvestGhLearnerWassce(ingestor, {
          maxPapersThisRun: explicitMaxPages ? maxPages : 60,
          concurrency: 3,
          deadlineEpochMs,
        });
        itemsFetched += s.fetched;
        newCanonical += s.newCanonical;
        clonesLinked += s.clonesLinked;
        keyConflicts += s.keyConflicts;
        if (s.hasMoreWork) needsContinuation = true;
      } else if (adapter === "acadmate-ng") {
        const s = await harvestAcadmateNg(ingestor, {
          maxPagesThisRun: explicitMaxPages ? maxPages : 200,
          concurrency: 4,
          deadlineEpochMs,
        });
        itemsFetched += s.fetched;
        newCanonical += s.newCanonical;
        clonesLinked += s.clonesLinked;
        keyConflicts += s.keyConflicts;
        if (s.hasMoreWork) needsContinuation = true;
      } else if (adapter === "ng-qbanks") {
        const s = await harvestNgQbanks(ingestor, {
          maxFetchesThisRun: explicitMaxPages ? Math.max(60, maxPages) : 1800,
          concurrency: 4,
          deadlineEpochMs,
        });
        itemsFetched += s.fetched;
        newCanonical += s.newCanonical;
        clonesLinked += s.clonesLinked;
        keyConflicts += s.keyConflicts;
        if (s.hasMoreWork) needsContinuation = true;
      } else if (adapter === "github-datasets") {
        const s = await harvestGithubDatasets(ingestor, deadlineEpochMs);
        itemsFetched += s.fetched;
        newCanonical += s.newCanonical;
        clonesLinked += s.clonesLinked;
        keyConflicts += s.keyConflicts;
        if (s.hasMoreWork) needsContinuation = true;

        const w = await harvestWaecElearning(ingestor, { maxPagesThisRun: 20, deadlineEpochMs });
        itemsFetched += w.fetched;
        newCanonical += w.newCanonical;
        clonesLinked += w.clonesLinked;
        keyConflicts += w.keyConflicts;
        if (w.hasMoreWork) needsContinuation = true;

        const wb = await harvestWaybackArchive(ingestor, { maxPagesThisRun: 25, deadlineEpochMs });
        itemsFetched += wb.fetched;
        newCanonical += wb.newCanonical;
        clonesLinked += wb.clonesLinked;
        keyConflicts += wb.keyConflicts;
        if (wb.hasMoreWork) needsContinuation = true;
      } else if (adapter === "schoolngr") {
        const s = await harvestSchoolNgrClassroom(ingestor, {
          maxPagesThisRun: explicitMaxPages ? maxPages : 1800,
          pagesPerSubjectSlice: 120,
          concurrency: 6,
          deadlineEpochMs,
        });
        itemsFetched += s.fetched;
        newCanonical += s.newCanonical;
        clonesLinked += s.clonesLinked;
        keyConflicts += s.keyConflicts;
        if (s.hasMoreWork) needsContinuation = true;
      } else if (adapter === "wp-portals") {
        const s = await harvestWpExamPortals(ingestor, {
          maxPagesThisRun: Math.max(20, Math.floor(maxPages / 2)),
          deadlineEpochMs,
        });
        itemsFetched += s.fetched;
        newCanonical += s.newCanonical;
        clonesLinked += s.clonesLinked;
        keyConflicts += s.keyConflicts;
        if (s.hasMoreWork) needsContinuation = true;
      } else if (adapter === "myschoolgist") {
        const s = await harvestMySchoolGist(ingestor, {
          maxPagesThisRun: Math.max(15, Math.floor(maxPages / 2)),
          deadlineEpochMs,
        });
        itemsFetched += s.fetched;
        newCanonical += s.newCanonical;
        clonesLinked += s.clonesLinked;
        keyConflicts += s.keyConflicts;
        if (s.hasMoreWork) needsContinuation = true;
      } else if (adapter === "passnownow") {
        const s = await harvestPassnownow(ingestor, {
          maxPagesThisRun: Math.max(15, Math.floor(maxPages / 2)),
          deadlineEpochMs,
        });
        itemsFetched += s.fetched;
        newCanonical += s.newCanonical;
        clonesLinked += s.clonesLinked;
        keyConflicts += s.keyConflicts;
        if (s.hasMoreWork) needsContinuation = true;
      } else if (adapter === "assure") {
        const s = await harvestAssurePortal(ingestor, {
          maxPagesThisRun: Math.max(15, Math.floor(maxPages / 2)),
          deadlineEpochMs,
        });
        itemsFetched += s.fetched;
        newCanonical += s.newCanonical;
        clonesLinked += s.clonesLinked;
        keyConflicts += s.keyConflicts;
        if (s.hasMoreWork) needsContinuation = true;
      } else if (adapter === "public-classroom") {
        const s = await harvestPublicClassroom(ingestor, {
          subjectFilter: subjectFilter || undefined,
          maxPagesThisRun: explicitMaxPages ? maxPages : 1800,
          deadlineEpochMs,
        });
        itemsFetched += s.fetched;
        newCanonical += s.newCanonical;
        clonesLinked += s.clonesLinked;
        keyConflicts += s.keyConflicts;
        if (s.hasMoreWork) needsContinuation = true;
      }
    }

    if (sourceMode === "all" || sourceMode === "schoolngr") {
      try {
        const bf = await backfillMissingSchoolNgrDiagrams({
          maxQuestions: 350,
          concurrency: 6,
          deadlineEpochMs,
        });
        if (bf.hasMoreWork) needsContinuation = true;
      } catch (err) {
        console.error("[DiagramBackfill] Backfill warning:", err);
      }
    }

    try {
      await runCaptureAudit();
    } catch (err) {
      console.error("[CaptureAudit] Audit failed:", err);
    }

    const updatedCursors = await loadCursors();
    const anyReadyActive = updatedCursors.some((c) => isCursorRunnable(c));
    const anyCircuitPaused = updatedCursors.some((c) => c.status === "active" && isCursorCircuitPaused(c));
    const anyCoolingDown =
      anyCircuitPaused ||
      updatedCursors.some((c) => c.status === "blocked" || c.status === "asn_quarantined");

    const runStatus =
      needsContinuation || anyReadyActive
        ? "continuing"
        : anyCoolingDown
          ? "standby_cooldown"
          : "completed";

    await appendRunHistory({
      runId,
      source: sourceMode,
      itemsFetched,
      newCanonical,
      clonesLinked,
      keyConflicts,
      status: runStatus,
      timestamp: new Date().toISOString(),
    });

    const telemetry = await buildAndWritePublicTelemetry(
      runStatus === "continuing"
        ? "continuing"
        : runStatus === "standby_cooldown"
          ? "standby_cooldown"
          : "healthy",
      sourceMode
    );

    await setGithubOutput("needs_continuation", anyReadyActive || needsContinuation ? "true" : "false");
    console.log(
      `[Done] Harvested ${itemsFetched} items (+${newCanonical} canonical, ${clonesLinked} clones). Status: ${runStatus}. Vault total: ${telemetry.totals.canonicalQuestions}`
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
  } finally {
    await closeNgQbanksBrowser().catch(() => undefined);
    await closeSharedBrowser();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
