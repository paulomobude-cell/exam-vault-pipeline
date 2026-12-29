# Cleaned Export (`2.2.0-split-obj-theory`)

This directory is **isolated from `vault/`** so subsequent harvester runs do not overwrite it.
Every net-new question has been **manually reviewed and mapped** to the `eduprep-db` taxonomy (`Subject → Topic → SubTopic`).

## Directory Layout

| Path | Count | Description |
| --- | ---: | --- |
| `batches/{SUBJ}-batch-{NNN}.json` | **70,666** | **OBJ/MCQ only.** Every question has `eduprepTaxonomy` (`subjectId`, `topicId`, `subTopicId`, `matchMethod: "manual_review"`) and ≥4 options. `403` items reference local WebP diagrams in `vault/assets/`. |
| `theory/theory-questions.json` | **1,856** | **Theory only.** Separate from `batches/` so OBJ importers never pull in Theory questions. |
| `passages.json` | **673** | Comprehension/cloze/literature passages referenced by `passageId`. |
| `broken-quarantine.json` | **1,144** | Items flagged `BROKEN:` during manual review (missing unrecoverable diagrams/maps/tables/passages or corrupted OCR), excluded from `batches/` and `theory/`. |
| `manifest.json` | — | Totals and per-subject counts (`objQuestions`, `theoryQuestions`, `brokenQuarantined`, `skippedAlreadyInEduprep`, `batchFiles`). |
| `eduprep-taxonomy-snapshot.json` | — | Read-only snapshot of `eduprep-db` taxonomy (`25` subjects, `663` topics, `2,001` subtopics). |
| `grouped-by-topic-index.json` | — | Pure count summary aggregated from the manual labels. |
| `labels/*.jsonl` | — | Raw per-part manual review logs. |
| `wrong-subject-flags.json` | — | Full audit log of `234` cross-subject re-homes + `1,144` `BROKEN:` flags. |
| `eduprep-import-ledger.json` | — | Import tracking ledger (pilot 5k was tested & reverted; `shippedIds: []`). |

## Totals

- **Clean vault questions:** 94,706
- **Already in `eduprep-db` (deduplicated out):** 21,040
- **Net-new clean (`70,666` OBJ + `1,856` Theory):** **72,522**
  - Includes **234** valid cross-subject questions re-homed to their proper `eduprep-db` subject.
  - **0** missing taxonomy links, **0** duplicate IDs, **0** `BROKEN:` flags inside `batches/` or `theory/`.
- **Broken quarantined:** **1,144**

## Notes for `eduprep-db` Integration

- **No separate pool table** — `eduprep-db` stores pool items in `Question` + `QuestionOption` + `QuestionTag`.
- To avoid touching live (`isPublic = 1`) or rejected (`pool:rejected`, `rejectReason IS NOT NULL`) rows, import OBJ items with:
  - `isPublic = 0`, `reviewedAt = NULL`, `rejectReason = NULL`, `explanationHtml = NULL`, `examId = NULL`
  - `QuestionOption.isCorrect = 0` (ready for human/reviewer answering)
  - `QuestionTag.tag = 'pool:needs-answer'`
  - `INSERT OR IGNORE` (unique index on `Question.contentKey`)
- Reference script: `scripts/ship-eduprep-pool.py`
