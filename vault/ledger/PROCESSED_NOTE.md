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

- **Wave 3 (`cleaned-export-v3/`, 4.0.0-wave3-clean-pre-label):**
  - Scope: **`JAMB`, `WAEC`, `NECO`, `POST_UTME` only** (BECE held back).
  - Built from the `71,362` Nigeria-only verified vault questions that were NOT in Wave 1/2 clean exports, filtered first against all `241,712` Wave 1+2 clean questions, then filtered against the read-only live `eduprep-db` snapshot (`snapshots/eduprep-live-2026-12-30.jsonl.gz`, 119,049 rows: 46,508 public + 68,591 Wave 1 pool + 3,942 rejected + 8 other private), then cleaned only net-new survivors.
  - Live `eduprep-db` overlap removed: **25,111** same-year duplicates (`23,241` exact stem+year + `1,870` near-duplicate); `9` same-stem different-year rows kept as net-new.
  - **`883`** net-new OBJ questions staged in `cleaned-export-v3/batches/*.json`; **`11`** net-new Theory/Practical in `cleaned-export-v3/theory/theory-questions.json` (pending manual `eduprepTaxonomy` labeling).
  - `1,859` already-quarantined Wave 1/2 rows and `1,550` BECE-only items excluded.

## Excluded From Export (Keep Collecting in `vault/`)

The harvester should **continue collecting** these exam bodies into `vault/`, but they are **not** included in `cleaned-export/`, `cleaned-export-v2/` or `cleaned-export-v3/` yet:
- `BECE`
- `GMAT_GRE`, `MMLU`, `RACE`, `ARC`, `SCIQ`, `SAT`, `USMLE`

## Rules for Future Runs

1. Skip IDs in `processed-export-ledger.json -> alreadyProcessedIds`, `wave2QueuedIds`, and `wave3QueuedIds`.
2. Deduplicate using `(subjectCode, examBody, examYear, questionNumber)` and `(normalizedStem, examYear)` — **never** collapse identical stems from different years.
3. Compare against live `eduprep-db` (read-only) before starting manual topic/subtopic labeling.
4. Keep `cleaned-export/`, `cleaned-export-v2/` and `cleaned-export-v3/` isolated from `vault/`.
