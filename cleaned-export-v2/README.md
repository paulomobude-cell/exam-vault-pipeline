# Wave 2 Cleaned Export (`3.1.0-wave2-clean-pre-label`)

Isolated from both `vault/` and Wave 1 (`cleaned-export/`). Built by `scripts/build-wave2-clean.py` + gap-closure pass.

## Scope & Deduplication Rules

- **Included exam bodies:** `JAMB`, `WAEC`, `NECO`, `POST_UTME` only.
- **Excluded (still collected in `vault/`):** `BECE`, `GMAT_GRE`, `MMLU`, `RACE`, `ARC`, `SCIQ`, `SAT`, `USMLE`.
- **Year + position-aware dedupe:**
  - Same `(subjectCode, examBody, examYear, questionNumber)` → collapsed (richest record kept).
  - Same `(normalizedStem, examYear)` → collapsed.
  - Same stem in **different years** → **kept** as net-new (`1,139` vs Wave 1, `3,056` vs `eduprep-db`).
- **Compared read-only against live `eduprep-db` (`119,049` rows):** `46,508` live + `68,591` `pool:needs-answer` + `3,940` `pool:rejected`.
- **Gap closure pass (`3.1.0`):**
  - **73** 5-option items with a duplicate extra option fixed in place (≥4 unique options kept, `verifiedAnswer` remapped).
  - **615** missing-diagram/map items (no `assets`, no inline image/SVG) moved to `broken-quarantine.json`.
  - **192** exact case-sensitive duplicate-option items leaving `<4` unique options moved to `broken-quarantine.json`.

## Contents

| Path | Count | Description |
| --- | ---: | --- |
| `batches/{SUBJ}-batch-{NNN}.json` | **161,446** | Clean OBJ/MCQ questions (`102` files, `0` real dupes, `0` missing-diagram refs, `0` case-sensitive dup options, `eduprepTaxonomy: null`). |
| `theory/theory-questions.json` | **7,744** | Clean Theory & Practical questions, isolated from OBJ batches. |
| `passages.json` | **318** | Linked comprehension/cloze/literature passages referenced by `passageId`. |
| `broken-quarantine.json` | **807** | `615` missing diagrams/maps + `192` duplicate-option (`<4` unique). |
| `quarantine-invalid.json` | **354** | Short stems (`<8` chars) or OBJ items with `<4` options. |
| `dedupe-report.json` | — | Full funnel counts, gap-closure stats, examBody breakdown, and top source prefixes. |
| `manifest.json` | — | Per-subject OBJ, Theory/Practical, and quarantine counts + batch file index. |
