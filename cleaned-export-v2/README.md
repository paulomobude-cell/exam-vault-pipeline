# Wave 2 Cleaned Export (`3.0.0-wave2-pre-label`)

Isolated from both `vault/` and Wave 1 (`cleaned-export/`). Built by `scripts/build-wave2-clean.py`.

## Scope & Deduplication Rules

- **Included exam bodies:** `JAMB`, `WAEC`, `NECO`, `POST_UTME` only.
- **Excluded (still collected in `vault/`):** `BECE`, `GMAT_GRE`, `MMLU`, `RACE`, `ARC`, `SCIQ`, `SAT`, `USMLE`.
- **Year + position-aware dedupe:**
  - Same `(subjectCode, examBody, examYear, questionNumber)` → collapsed (richest record kept).
  - Same `(normalizedStem, examYear)` → collapsed.
  - Same stem in **different years** → **kept** as net-new (`1,139` vs Wave 1, `3,056` vs `eduprep-db`).
- **Compared read-only against live `eduprep-db` (`119,049` rows):** `46,508` live + `68,591` `pool:needs-answer` + `3,940` `pool:rejected`.

## Contents

| Path | Count | Description |
| --- | ---: | --- |
| `batches/{SUBJ}-batch-{NNN}.json` | **162,253** | Clean OBJ/MCQ questions (`102` files, `eduprepTaxonomy: null` — ready for manual topic/subtopic review). |
| `theory/theory-questions.json` | **7,744** | Clean Theory & Practical questions, isolated from OBJ batches. |
| `passages.json` | **318** | Linked comprehension/cloze/literature passages referenced by `passageId`. |
| `quarantine-invalid.json` | **354** | Short stems (`<8` chars) or OBJ items with `<4` options. |
| `dedupe-report.json` | — | Full funnel counts, examBody breakdown, and top source prefixes. |
| `manifest.json` | — | Per-subject OBJ and Theory/Practical counts + batch file index. |
