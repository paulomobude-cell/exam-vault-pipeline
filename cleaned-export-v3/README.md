# Wave 3 Cleaned Export (`4.0.0-wave3-clean-pre-label`)

Built by `scripts/build-wave3-clean.py` on 2026-12-30. Isolated from `vault/`, Wave 1 (`cleaned-export/`) and Wave 2 (`cleaned-export-v2/`).

## What it is

The `71,362` Nigeria-only verified vault questions that were NOT in Wave 1 or Wave 2 were **first filtered against all 241,712 already-cleaned questions** (Wave 1 + Wave 2) and the read-only live `eduprep-db` snapshot (`snapshots/eduprep-live-2026-12-30.jsonl.gz`), then only the genuine net-new survivors were cleaned and exported here. Normalization is Unicode-aware so Arabic and other non-Latin stems remain distinct.

## Scope & Rules

- **Included exam bodies:** `JAMB`, `WAEC`, `NECO`, `POST_UTME` only (same as Wave 2).
- **Held back (still collected in `vault/`):** `BECE` only — 1,550 net-new BECE items not exported here.
- **Excluded already-rejected rows:** 1,859 rows already quarantined in earlier waves (`1,144` Wave 1 broken + `807` Wave 2 broken + `354` Wave 2 invalid; unions overlap) were not re-cleaned.
- **Dedupe vs Wave 1 + Wave 2 clean exports** (same year only; different-year repeats kept):
  - Same `(subjectCode, examBody, examYear, questionNumber)` dropped
  - Same `(normalizedStem, examYear)` dropped
  - Near-duplicate within same year (bigram Jaccard >= 0.85 + identical digit/negation signature) dropped
  - Same stem in a **different year** kept as net-new (1,235 kept vs exports)
- **Dedupe vs live `eduprep-db`** (read-only snapshot of **119,049** Question rows: 46,508 live public + 68,591 Wave 1 pool + 3,942 rejected + 8 other private):
  - Exact `(normalizedStem, examYear)` dropped: **23,241**
  - Near-duplicate same year (bigram Jaccard >= 0.85 + identical digit/negation signature) dropped: **1,870**
  - Same stem in a **different year** kept as net-new: **9**
- **Internal Wave 3 dedupe** (richest wins): same year + position and same year + stem collapsed; different-year repeats kept.
- **Gap closure:** 47 duplicate extra 5th options fixed in place; 0 invalid items (all surviving source rows were capture-verified in the Nigeria-scope audit).

## Funnel

| Stage | Count |
| --- | ---: |
| Nigeria-only verified vault questions | 311,762 |
| Already in Wave 1 or Wave 2 clean exports | 240,400 |
| **Not in either clean export (raw candidate pool)** | **71,362** |
| — already quarantined in earlier waves | 1,859 |
| — BECE-only (held back) | 1,550 |
| — duplicate of Wave 1/2 export (same year) | 32,282 |
| — invalid (short stem / bad options) | 0 |
| — internal Wave 3 duplicate (same year) | 9,666 |
| — already in live `eduprep-db` (same year; exact 23,241 + near 1,870) | 25,111 |
| **Net-new clean Wave 3 (OBJ + Theory)** | **894** |

## Contents

| Path | Count | Description |
| --- | ---: | --- |
| `batches/{SUBJ}-batch-{NNN}.json` | **883** | Clean OBJ/MCQ questions (`23` files, `eduprepTaxonomy: null` pending manual labeling). |
| `theory/theory-questions.json` | **11** | Clean Theory & Practical questions, isolated from OBJ batches. |
| `passages.json` | **0** | Linked comprehension/cloze/literature passages referenced by `passageId`. |
| `dedupe-report.json` | — | Full funnel, legacy quarantine breakdown, body/subject/source counts. |
| `manifest.json` | — | Per-subject OBJ/Theory counts + batch file index. |
