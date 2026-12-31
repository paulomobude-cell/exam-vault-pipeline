# Wave 4 Net-New Snapshot (`5.0.0-wave4-latest-harvest`)

Source: `paulomobude-cell/exam-vault-pipeline@main` commit `404301a67298875cab33c9b74677f4834b3c459a` (harvest sync 2026-12-31T15:54:33Z).
Imported into `eduprep-db` as private, non-diagnostic `pool:needs-answer` on 2026-12-31.

## Counts
- Raw target-scope candidates before cleaning: **96,329** (94,669 OBJ, 1,601 theory, 59 practical)
- Cleaned/deduped net-new OBJ survivors: **13,744**
- Manually labeled OBJ: **13,645** (12,998 new labels + 647 reused Wave 3 labels; 13 invalid Wave 3 subtopics fixed)
- BROKEN OBJ excluded from import: **718**
- Cross-subject rehomed OBJ: **117**
- Held back — no Technical Drawing taxon: **99**
- Excluded rendered duplicate: **1**
- Imported OBJ: **12,926**
- Imported options: **53,662**
- Imported needs-answer tags: **12,926**
- Theory/practical survivors in `theory/theory-questions.json` (unlabeled, not imported): **220**
- Passages saved: **124**
- Objective questions with inlined/linked passages: **406**
- Image-linked imported OBJ: **487**; all image URLs were verified reachable.
- Assets uploaded/verified to R2 for the candidate set: **559**.

## Files
- `batches/` — labeled OBJ records grouped by subject (1,000 max per file), with `eduprepTaxonomy` attached.
- `labels/wave4-obj.jsonl` — all 13,645 validated manual OBJ labels.
- `theory/theory-questions.json` — cleaned unlabeled theory/practical survivors.
- `passages.json` — linked passages used by this snapshot.
- `wrong-subject-flags.json` — all BROKEN and rehome audit notes.
- `rehome-log.json` — genuine cross-subject rehomes.
- `imported-obj-ids.json` — the 12,926 OBJ IDs inserted into production.
- `broken-obj-ids.json`, `held-back-tdr-ids.json`, `excluded-rendered-duplicate-ids.json`.
- `manifest.json` — full counts, subject breakdown, batch file list, source commit and production post-import totals.

## Production totals after import
- Questions: **283,114**
- `pool:needs-answer`: **232,656**
- Options: **1,148,906**
- Public questions unchanged: **46,508**
- Rejected questions unchanged: **3,942**
