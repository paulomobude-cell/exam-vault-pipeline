import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { RawHarvestedQuestion } from "../lib/types.js";
import { normalizeArbitraryJsonItem } from "./github-repos.js";
import { VaultIngestor } from "../lib/git-vault.js";

/**
 * Zero-AI local dump importer:
 * Drop any .json or .jsonl past-question dump into inbox/ and it is normalized,
 * deduplicated, and converted into canonical shards + SQL batches automatically.
 */
export async function harvestInboxJsonDumps(ingestor: VaultIngestor) {
  const inboxDir = path.resolve("inbox");
  if (!fsSync.existsSync(inboxDir)) {
    return { fetched: 0, newCanonical: 0, clonesLinked: 0, keyConflicts: 0 };
  }

  const files = (await fs.readdir(inboxDir))
    .filter((f) => f.endsWith(".json") || f.endsWith(".jsonl"))
    .sort();

  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;

  for (const file of files) {
    const full = path.join(inboxDir, file);
    const rawText = await fs.readFile(full, "utf8");
    let rawItems: any[] = [];

    if (file.endsWith(".jsonl")) {
      rawItems = rawText
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    } else {
      const parsed = JSON.parse(rawText);
      rawItems = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.questions)
          ? parsed.questions
          : Array.isArray(parsed?.data)
            ? parsed.data
            : [];
    }

    const normalized: RawHarvestedQuestion[] = [];
    rawItems.forEach((item, idx) => {
      const q = normalizeArbitraryJsonItem(item, `inbox:${file}`, idx);
      if (q) normalized.push(q);
    });

    const stats = await ingestor.ingestBatch(normalized);
    fetched += normalized.length;
    newCanonical += stats.newCanonical;
    clonesLinked += stats.clonesLinked;
    keyConflicts += stats.keyConflicts;

    // Remove processed dump from inbox/ so it isn't re-parsed next run
    await fs.unlink(full);
    console.log(`[InboxDump] Imported ${file}: ${normalized.length} questions (+${stats.newCanonical} new)`);
  }

  return { fetched, newCanonical, clonesLinked, keyConflicts };
}
