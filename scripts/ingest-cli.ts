import "dotenv/config";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { extractBooklet } from "./1-extract-pdf.js";
import { processExtractedBooklet } from "./2-verify-and-dedupe.js";
import { buildAndWritePublicTelemetry } from "./3-build-telemetry.js";
import { appendRunHistory, loadBookletLedger, upsertBookletLedger } from "./lib/git-vault.js";
import { BookManifest, ExamBody } from "./lib/types.js";

const MAX_RUNTIME_MINUTES = Number(process.env.MAX_RUNTIME_MINUTES ?? "285");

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

/**
 * Parses double-underscore PDF filenames:
 *   EXAM__SUBJECT__VARIANT_OR_INSTITUTION__SLUG.pdf
 * Examples:
 *   JAMB__PHY__MAIN__1978-2026-compendium.pdf
 *   WAEC__CHM__MAY_JUNE__1988-2026.pdf
 *   POST_UTME__ENG__UNILAG__2006-2026-sciences.pdf
 */
export function parseFilenameToManifest(fileNameOrPath: string, localPdfPath: string, sourceRef: string): BookManifest | null {
  const base = path.basename(fileNameOrPath).replace(/\.pdf$/i, "");
  const parts = base.split("__");
  if (parts.length < 4) return null;

  const examBody = parts[0].toUpperCase() as ExamBody;
  if (!["JAMB", "WAEC", "NECO", "POST_UTME"].includes(examBody)) return null;

  const subjectCode = parts[1].toUpperCase();
  const third = parts[2].toUpperCase();
  const slug = parts.slice(3).join("-").toLowerCase();

  return {
    bookId: `${examBody.toLowerCase()}-${subjectCode.toLowerCase()}-${third.toLowerCase()}-${slug}`,
    pdfPath: localPdfPath,
    sourceRef,
    subjectCode,
    defaultExamBody: examBody,
    defaultVariant: examBody === "POST_UTME" ? "MAIN" : third,
    institutionCode: examBody === "POST_UTME" ? third : "",
    facultyCode: "",
  };
}

async function downloadFile(url: string, destPath: string) {
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(destPath, buf);
}

/**
 * Auto-discovers the next PDF to process from:
 * 1. Explicit CLI arguments (--pdfUrl or --inboxFile)
 * 2. Unfinished booklet in vault/ledger/booklets.json
 * 3. Newly committed PDF inside inbox/*.pdf
 * 4. Large PDFs (>95 MB up to 2 GB) attached to GitHub Release tag `raw-scans` in this repo
 */
async function resolveNextBooklet(): Promise<{ manifest: BookManifest | null; cleanupInboxFile?: string }> {
  const explicitBookId = getArg("--bookId");
  const explicitPdfUrl = getArg("--pdfUrl");
  const explicitInboxFile = getArg("--inboxFile");
  const explicitSubject = getArg("--subject");
  const explicitExamBody = (getArg("--examBody", "JAMB").toUpperCase() as ExamBody);
  const explicitInstitution = getArg("--institution", "");

  const ledger = await loadBookletLedger();
  const completedRefs = new Set(ledger.filter((b) => b.status === "completed").map((b) => b.sourceRef));

  // Case A: Explicit PDF URL passed via workflow_dispatch
  if (explicitPdfUrl) {
    const tmpPdf = path.resolve(".tmp/input.pdf");
    await downloadFile(explicitPdfUrl, tmpPdf);
    const urlName = explicitPdfUrl.split("/").pop()?.split("?")[0] ?? "manual.pdf";
    const parsed = parseFilenameToManifest(urlName, tmpPdf, explicitPdfUrl);
    if (parsed) return { manifest: parsed };

    if (!explicitBookId || !explicitSubject) {
      throw new Error("When --pdfUrl does not follow EXAM__SUBJECT__VARIANT__SLUG.pdf naming, pass --bookId and --subject.");
    }
    return {
      manifest: {
        bookId: explicitBookId,
        pdfPath: tmpPdf,
        sourceRef: explicitPdfUrl,
        subjectCode: explicitSubject.toUpperCase(),
        defaultExamBody: explicitExamBody,
        defaultVariant: "MAIN",
        institutionCode: explicitInstitution.toUpperCase(),
      },
    };
  }

  // Case B: Explicit file inside inbox/
  if (explicitInboxFile) {
    const full = path.resolve(explicitInboxFile.startsWith("inbox/") ? explicitInboxFile : path.join("inbox", explicitInboxFile));
    if (fsSync.existsSync(full)) {
      const rel = `inbox/${path.basename(full)}`;
      const parsed = parseFilenameToManifest(full, full, rel);
      if (parsed) return { manifest: parsed, cleanupInboxFile: full };
    }
  }

  // Case C: Resume any partially extracted booklet
  const unfinished = ledger.find((b) => b.status === "extracting");
  if (unfinished) {
    if (unfinished.sourceRef.startsWith("inbox/")) {
      const full = path.resolve(unfinished.sourceRef);
      if (fsSync.existsSync(full)) {
        return {
          manifest: {
            bookId: unfinished.bookId,
            pdfPath: full,
            sourceRef: unfinished.sourceRef,
            subjectCode: unfinished.subjectCode,
            defaultExamBody: unfinished.examBody,
            defaultVariant: unfinished.variant,
            institutionCode: unfinished.institutionCode,
            facultyCode: unfinished.facultyCode,
          },
          cleanupInboxFile: full,
        };
      }
    } else if (unfinished.sourceRef.startsWith("release:raw-scans/") && process.env.GITHUB_REPOSITORY) {
      const assetName = unfinished.sourceRef.replace("release:raw-scans/", "");
      const tmpPdf = path.resolve(".tmp", assetName);
      execFileSync(
        "gh",
        ["release", "download", "raw-scans", "--repo", process.env.GITHUB_REPOSITORY, "--pattern", assetName, "--dir", ".tmp", "--clobber"],
        { stdio: "inherit" }
      );
      return {
        manifest: {
          bookId: unfinished.bookId,
          pdfPath: tmpPdf,
          sourceRef: unfinished.sourceRef,
          subjectCode: unfinished.subjectCode,
          defaultExamBody: unfinished.examBody,
          defaultVariant: unfinished.variant,
          institutionCode: unfinished.institutionCode,
          facultyCode: unfinished.facultyCode,
        },
      };
    } else if (unfinished.sourceRef.startsWith("http")) {
      const tmpPdf = path.resolve(".tmp/resume.pdf");
      await downloadFile(unfinished.sourceRef, tmpPdf);
      return {
        manifest: {
          bookId: unfinished.bookId,
          pdfPath: tmpPdf,
          sourceRef: unfinished.sourceRef,
          subjectCode: unfinished.subjectCode,
          defaultExamBody: unfinished.examBody,
          defaultVariant: unfinished.variant,
          institutionCode: unfinished.institutionCode,
          facultyCode: unfinished.facultyCode,
        },
      };
    }
  }

  // Case D: Scan inbox/*.pdf committed to the repo
  const inboxDir = path.resolve("inbox");
  if (fsSync.existsSync(inboxDir)) {
    const pdfs = (await fs.readdir(inboxDir)).filter((f) => f.toLowerCase().endsWith(".pdf")).sort();
    for (const pdfFile of pdfs) {
      const rel = `inbox/${pdfFile}`;
      if (completedRefs.has(rel)) continue;
      const full = path.join(inboxDir, pdfFile);
      const parsed = parseFilenameToManifest(pdfFile, full, rel);
      if (parsed) return { manifest: parsed, cleanupInboxFile: full };
    }
  }

  // Case E: Scan GitHub Release `raw-scans` (supports >100 MB up to 2 GB PDFs 100% inside GitHub!)
  if (process.env.GITHUB_REPOSITORY && process.env.GH_TOKEN) {
    try {
      const releaseJson = execFileSync(
        "gh",
        ["release", "view", "raw-scans", "--repo", process.env.GITHUB_REPOSITORY, "--json", "assets"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
      );
      const assets = (JSON.parse(releaseJson).assets ?? []) as Array<{ name: string }>;
      for (const a of assets) {
        if (!a.name.toLowerCase().endsWith(".pdf")) continue;
        const ref = `release:raw-scans/${a.name}`;
        if (completedRefs.has(ref)) continue;
        const tmpPdf = path.resolve(".tmp", a.name);
        await fs.mkdir(".tmp", { recursive: true });
        execFileSync(
          "gh",
          ["release", "download", "raw-scans", "--repo", process.env.GITHUB_REPOSITORY, "--pattern", a.name, "--dir", ".tmp", "--clobber"],
          { stdio: "inherit" }
        );
        const parsed = parseFilenameToManifest(a.name, tmpPdf, ref);
        if (parsed) return { manifest: parsed };
      }
    } catch {
      // No `raw-scans` release created yet — normal when idle
    }
  }

  return { manifest: null };
}

/**
 * Once an inbox/*.pdf booklet is 100% extracted & audited:
 * 1. Archives the original PDF onto this repo's `raw-scans-archive` GitHub Release (free 2 GB/file storage).
 * 2. Deletes the raw PDF from `inbox/` and temporary page checkpoints from `vault/checkpoints/{bookId}/`
 *    so the Git repository tree stays fast and compact forever.
 */
async function archiveCompletedInboxPdf(bookId: string, cleanupInboxFile?: string) {
  const checkpointDir = path.resolve("vault/checkpoints", bookId);
  await fs.rm(checkpointDir, { recursive: true, force: true });

  if (cleanupInboxFile && fsSync.existsSync(cleanupInboxFile)) {
    if (process.env.GITHUB_REPOSITORY && process.env.GH_TOKEN) {
      try {
        execFileSync(
          "gh",
          ["release", "view", "raw-scans-archive", "--repo", process.env.GITHUB_REPOSITORY],
          { stdio: "ignore" }
        );
      } catch {
        try {
          execFileSync(
            "gh",
            [
              "release",
              "create",
              "raw-scans-archive",
              "--repo",
              process.env.GITHUB_REPOSITORY,
              "--title",
              "Archived Source Exam PDFs",
              "--notes",
              "Automated archive of ingested `inbox/` PDFs so Git clones remain lightweight.",
            ],
            { stdio: "inherit" }
          );
        } catch {
          // Ignore if concurrent creation
        }
      }

      try {
        execFileSync(
          "gh",
          ["release", "upload", "raw-scans-archive", cleanupInboxFile, "--repo", process.env.GITHUB_REPOSITORY, "--clobber"],
          { stdio: "inherit" }
        );
        await fs.unlink(cleanupInboxFile);
        console.log(`[Archive] Moved completed PDF ${path.basename(cleanupInboxFile)} to GitHub Release 'raw-scans-archive'.`);
      } catch (err) {
        console.warn("[Archive] Could not upload to Release; keeping PDF in inbox:", err);
      }
    }
  }
}

async function main() {
  const deadlineEpochMs = Date.now() + MAX_RUNTIME_MINUTES * 60 * 1000;
  const { manifest, cleanupInboxFile } = await resolveNextBooklet();

  if (!manifest) {
    console.log("[Idle] No queued PDFs in inbox/ or GitHub Release 'raw-scans'. Refreshing telemetry.");
    await buildAndWritePublicTelemetry("idle", null);
    await setGithubOutput("needs_continuation", "false");
    return;
  }

  if (!process.env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY secret is missing. Add GEMINI_API_KEY under GitHub Repo -> Settings -> Secrets -> Actions.");
  }

  const runId = process.env.GITHUB_RUN_ID
    ? `gh_${process.env.GITHUB_RUN_ID}_${process.env.GITHUB_RUN_ATTEMPT ?? "1"}`
    : `local_${crypto.randomUUID().slice(0, 8)}`;

  try {
    const ext = await extractBooklet(manifest, deadlineEpochMs);
    const verifyDeadline = Math.max(deadlineEpochMs, Date.now() + 25 * 60 * 1000);
    const dedupe = await processExtractedBooklet(manifest.bookId, verifyDeadline);

    const fullyDone = ext.completed && dedupe.completedAllExtracted;

    const ledger = await loadBookletLedger();
    const entry = ledger.find((b) => b.bookId === manifest.bookId);
    if (entry) {
      entry.status = fullyDone ? "completed" : "extracting";
      entry.updatedAt = new Date().toISOString();
      await upsertBookletLedger(entry);
    }

    if (fullyDone) {
      await archiveCompletedInboxPdf(manifest.bookId, cleanupInboxFile);
    }

    await appendRunHistory({
      runId,
      bookId: manifest.bookId,
      pagesProcessed: ext.newlyExtractedPages,
      newCanonical: dedupe.newCanonical,
      clonesLinked: dedupe.clonesLinked,
      quarantined: dedupe.quarantined,
      status: fullyDone ? "completed" : "continuing",
      timestamp: new Date().toISOString(),
    });

    await buildAndWritePublicTelemetry(fullyDone ? "healthy" : "continuing", manifest.bookId);
    await setGithubOutput("needs_continuation", fullyDone ? "false" : "true");
    await setGithubOutput("active_book_id", manifest.bookId);
  } catch (err: any) {
    const ledger = await loadBookletLedger();
    const entry = ledger.find((b) => b.bookId === manifest.bookId);
    if (entry) {
      entry.status = "failed";
      entry.updatedAt = new Date().toISOString();
      await upsertBookletLedger(entry);
    }

    await appendRunHistory({
      runId,
      bookId: manifest.bookId,
      pagesProcessed: 0,
      newCanonical: 0,
      clonesLinked: 0,
      quarantined: 0,
      status: "failed",
      errorMessage: String(err?.message ?? err),
      timestamp: new Date().toISOString(),
    });

    await buildAndWritePublicTelemetry("degraded", manifest.bookId);
    throw err;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
