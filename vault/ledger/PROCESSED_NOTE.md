# Processed Export Ledger Note (For Harvester & Future Agents)

Machine-readable registry: [`processed-export-ledger.json`](./processed-export-ledger.json)

## Already Worked On — Do NOT Re-process

- **Wave 1 (`cleaned-export/`, v2.2.0-split-obj-theory):**
  - `72,522` clean net-new questions manually labeled to `eduprep-db` taxonomy (`70,666` OBJ in `cleaned-export/batches/`, `1,856` Theory in `cleaned-export/theory/theory-questions.json`).
  - `68,591` OBJ questions are already live in `eduprep-db` under `pool:needs-answer` (`isPublic = 0`, `rejectReason = NULL`).
  - `1,144` broken/unrecoverable items quarantined in `cleaned-export/broken-quarantine.json`.
- **Wave 2 (`cleaned-export-v2/`, v3.0.0-wave2-pre-label):**
  - Scope: **`JAMB`, `WAEC`, `NECO`, `POST_UTME` only.**
  - Year + position-aware deduplication performed against Wave 1, internally across vault mirrors, and against live `eduprep-db` (`119,049` rows, read-only). Same-stem questions from **different years** were kept as net-new.
  - **`161,446`** net-new OBJ questions staged in `cleaned-export-v2/batches/*.json` (`0` missing-diagram refs, `0` case-sensitive duplicate options, `73` extra dup options fixed; pending manual `eduprepTaxonomy` labeling).
  - **`7,744`** net-new Theory/Practical questions in `cleaned-export-v2/theory/theory-questions.json`.
  - **`807`** broken items (`615` missing diagram/map + `192` dup options `<4` unique) quarantined in `cleaned-export-v2/broken-quarantine.json`.
  - **`354`** invalid items (short stem / OBJ `<4` options) quarantined in `cleaned-export-v2/quarantine-invalid.json`.

## Excluded From Export (Keep Collecting in `vault/`)

The harvester should **continue collecting** these exam bodies into `vault/`, but they are **not** included in `cleaned-export/` or `cleaned-export-v2/` yet:
- `BECE`
- `GMAT_GRE`, `MMLU`, `RACE`, `ARC`, `SCIQ`, `SAT`, `USMLE`

## Rules for Future Runs

1. Skip IDs in `processed-export-ledger.json -> alreadyProcessedIds` and `wave2QueuedIds`.
2. Deduplicate using `(subjectCode, examBody, examYear, questionNumber)` and `(normalizedStem, examYear)` — **never** collapse identical stems from different years.
3. Compare against live `eduprep-db` (read-only) before starting manual topic/subtopic labeling.
4. Keep `cleaned-export/` and `cleaned-export-v2/` isolated from `vault/`.
