# Cleaned Export (`2.0.0-net-new-manual`)

This directory is **isolated from `vault/`** so subsequent harvester runs do not overwrite it.

## What's Inside

| Path | Description |
| --- | --- |
| `manifest.json` | Export metadata, schema version (`2.0.0-net-new-manual`), totals, and per-subject progress (`manuallyLabeled`, `remainingToLabel`, `skippedAlreadyInEduprep`, `batchFiles`). |
| `batches/{SUBJ}-batch-{NNN}.json` | 52 batch files (≤2,000 Qs each) containing all **73,666 net-new** questions (deduplicated against Cloudflare D1 `eduprep-db`). Every question carries a validated `eduprepTaxonomy` object with `matchMethod: "manual_review"`. |
| `labels/*.jsonl` | Raw per-part manual review logs (`id`, `subjectId`, `topicId`, `subTopicId`, `wrongSubject`). |
| `eduprep-taxonomy-snapshot.json` | Read-only snapshot of `eduprep-db` taxonomy (`25` subjects, `663` topics, `2,001` subtopics). No writes were ever made to `eduprep-db`. |
| `grouped-by-topic-index.json` | Counting/aggregation summary built purely from the manually assigned `eduprepTaxonomy` labels (no automated classification). |
| `wrong-subject-flags.json` | All **1,378** questions flagged during manual review (`234` cross-subject re-homed + `1,144` `BROKEN:` missing maps/diagrams/tables/passages or corrupted OCR). |
| `passages.json` | All **673** linked comprehension/cloze/literature passages referenced by `passageId`. |

## Totals

- **Clean vault questions:** 94,706
- **Already in `eduprep-db` (deduplicated out):** 21,040
- **Net-new questions exported:** **73,666** (71,779 OBJ + 1,887 Theory; 90,454 appearances)
- **Manually labeled:** **73,666 / 73,666** (`remainingToLabel: 0`)
- **Taxonomy validation:** 0 missing labels, 0 invalid `(subjectId, topicId, subTopicId)` links, 0 duplicate IDs
- **Flagged for follow-up:** **1,378** (`234` cross-subject + `1,144` `BROKEN:`)

## Re-validating & Merging Labels

```bash
python3 scripts/apply-manual-labels.py
```

`scripts/apply-manual-labels.py` only validates and merges manual label logs from `cleaned-export/labels/*.jsonl` against `eduprep-taxonomy-snapshot.json`; it performs zero automated topic/subtopic classification.
