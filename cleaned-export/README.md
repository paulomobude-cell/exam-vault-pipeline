# Cleaned Export (`2.1.0-net-new-clean`)

This directory is **isolated from `vault/`** so subsequent harvester runs do not overwrite it.

## What's Inside

| Path | Description |
| --- | --- |
| `manifest.json` | Export metadata, schema version (`2.1.0-net-new-clean`), totals, and per-subject counts (`netNewQuestions`, `manuallyLabeled`, `brokenQuarantined`, `skippedAlreadyInEduprep`, `batchFiles`). |
| `batches/{SUBJ}-batch-{NNN}.json` | 52 batch files containing **72,522 clean, ready-to-import net-new** questions (deduplicated against Cloudflare D1 `eduprep-db`). Every question carries a validated `eduprepTaxonomy` object with `matchMethod: "manual_review"` and **0 `BROKEN:` flags**. Includes **234** valid cross-subject questions re-homed to their proper `eduprep-db` subject. |
| `broken-quarantine.json` | All **1,144** questions flagged `BROKEN:` during manual review (missing diagrams/maps/charts/tables/passages, swapped passages, or corrupted OCR) — moved out of `batches/` and preserved here separately so nothing is lost. |
| `labels/*.jsonl` | Raw per-part manual review logs (`id`, `subjectId`, `topicId`, `subTopicId`, `wrongSubject`). |
| `eduprep-taxonomy-snapshot.json` | Read-only snapshot of `eduprep-db` taxonomy (`25` subjects, `663` topics, `2,001` subtopics). No writes were ever made to `eduprep-db`. |
| `grouped-by-topic-index.json` | Counting/aggregation summary built purely from the manually assigned `eduprepTaxonomy` labels of the **72,522 clean** questions. |
| `wrong-subject-flags.json` | Original full flag audit log (`234` cross-subject + `1,144` `BROKEN:`). |
| `passages.json` | All **673** linked comprehension/cloze/literature passages referenced by `passageId`. |

## Totals

- **Clean vault questions:** 94,706
- **Already in `eduprep-db` (deduplicated out):** 21,040
- **Net-new before quarantine:** 73,666 (100% manually reviewed & labeled)
- **Broken quarantined (`broken-quarantine.json`):** **1,144** (missing unrecoverable media/context or malformed OCR)
- **Clean, ready-to-import (`batches/*.json`):** **72,522** (0 `BROKEN:`, 234 cross-subject re-homed, 0 invalid taxonomy links, 0 duplicates)

## Note on Recoverability

Upstream source checks confirmed the 1,144 quarantined items are not recoverable from currently accessible repo assets:
- `sam-oye/questions` (696 + 23 items): `nigerianscholars.com` image URLs redirect to `ulearngo.com` and return HTTP 404.
- `donne4real/exam-prep-ng` (198 items): only 4 images total in repo.
- `VicThagOd/Campus-Guide` (176 items): 405 diagrams were already linked into `vault/assets/`.
- `mystudyos/mystudyos1` (58 items): only marketing/UI images, no exam diagrams.
