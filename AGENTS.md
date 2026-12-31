# AGENTS.md — READ THIS FIRST, EVERY TIME

This file is a permanent warning and operating manual for **every** agent working in this repository. The Wave 2 label set is **hand-curated**. Automation is allowed only for deterministic validation, counting, and mechanical rewrites from already-written labels. **Zero AI / zero API keys / zero automated classification in the pipeline.** If you are about to classify a question with a model, stop: you are doing it wrong.

## 1. Non-negotiables

1. **Never fabricate** a question, option, answer, explanation, passage, diagram, table, or asset. If required source material is missing (for example “the graph above” with no image/passage/asset), mark it `BROKEN` with a reason; do not invent content.
2. **Never write to a live `eduprep-db`.** The only source of truth for taxonomy is the committed read-only snapshot:
   `cleaned-export/eduprep-taxonomy-snapshot.json`.
3. **Manual labeling only.** `scripts/apply-manual-labels-v2.py` is validation + merge only. It must contain zero automated classification. Do not add hint/matching/classification logic to it.
4. **Only Nigerian exam bodies are in scope:** `JAMB`, `WAEC`, `NECO`, `POST_UTME`. `BECE` stays held back.
5. **Every `(subjectId, topicId, subTopicId)` must validate** against the snapshot. `subjectId` must exist, `topicId` must belong to that subject, and `subTopicId` (if present) must belong to that topic.
6. **If the chosen topic has subtopics, `subTopicId` MUST be non-null and valid.** Null `subTopicId` is legal only for legacy topics with **zero** subtopics (for example ENG `Vocabulary`). Prefer the modern topic + subtopic whenever one exists. A label with a null subtopic on a topic that has subtopics is a validation error and must be fixed.
7. **Never label an ID that already has a line in any `cleaned-export-v2/labels/*.jsonl` file.** Check both `-part-N` and `-tail-part-N` files before adding labels.
8. **Only the main agent writes repo label files.** Helpers/readers must not run while the applier is rewriting files. Run `scripts/apply-manual-labels-v2.py` serially (never two appliers at once). Always re-check `git status`/`git log` before editing or committing: another harness/machine has worked on this branch concurrently in the past. Never revert or overwrite another agent's work.
9. **Generated files are regenerated, not hand-edited.** Manual edits go in `cleaned-export-v2/labels/*.jsonl` only. Then run the applier to refresh `batches/*.json`, `manifest.json`, `rehome-log.json`, and `wrong-subject-flags.json`.
10. **Keep compact labels manually decided.** Taxonomy alias expansion is validation/serialization only.

## 2. Label record shape

Each JSONL line is:

```json
{"id": "...", "subjectId": "...", "topicId": "...", "subTopicId": "..." or null, "wrongSubject": null or "..."}
```

- Resolve all IDs from `cleaned-export/eduprep-taxonomy-snapshot.json`; never guess IDs.
- Preserve existing file style (one JSON object per line, `ensure_ascii=False`, trailing newline).

## 3. Subject mapping (25-subject taxonomy)

Legacy Wave 2 subject codes map as follows:

| Legacy code(s) | Taxonomy subject |
|---|---|
| `CIV` | Government |
| `DPR`, `CSC` | Computer Studies |
| `FDN`, `HMG` | Home Economics |
| `FUR_MTH` | Mathematics |
| `MKT` | Commerce |
| `SOC` | split by content into Economics / Geography / Government / History |
| `ISC` | split by content into Biology / Chemistry / Physics |

All other single-subject codes map to their obvious subject; the complete canonical table lives at the top of `scripts/apply-manual-labels-v2.py` (`SUBJECT_SLUG_BY_CODE` and `MULTI_SUBJECT_SLUGS_BY_CODE`).

## 4. Wrong-subject and BROKEN policy (strictly enforced)

- **A wrong-subject question must be placed in the correct taxonomy subject and logged.** Its `wrongSubject` field carries a **non-BROKEN** audit note naming the real subject and content, e.g. `"Home Economics: nutrition and health (scurvy/vitamin C)"`. This is the only way a cross-subject rehome is allowed.
- **A non-BROKEN `wrongSubject` note is allowed ONLY for a true cross-subject rehome** (target subject slug outside the legacy subject code's allowed slugs). A non-BROKEN note on a label that stays within its legacy subject is **forbidden** (the applier rejects it). If the taxonomy target is clarified within the same subject, fix the taxonomy fields and set `wrongSubject` to `null`.
- **`BROKEN` notes are canonical:** the string MUST start with `BROKEN: ` followed by a concrete reason, e.g. `"BROKEN: stem refers to 'the shell above' but no diagram, passage, or asset is present"`. Use BROKEN for missing diagrams/passages/tables, garbled options, truncated stems, or nonsensical answer/option pairings. BROKEN does **not** authorize a cross-subject move (a cross-subject target with a BROKEN note is rejected as a silent rehome); keep BROKEN items in the legacy allowed subject and choose the closest valid taxonomy entry.
- **Never silently ship a wrong-subject classification**, and never use a same-subject non-BROKEN note as a substitute for fixing the taxonomy.
- The applier enforces all of the above. After running it:
  - every non-BROKEN note must appear in `rehome-log.json`;
  - `manifest.totals.crossSubjectRehomed` MUST equal `len(rehome-log.json)`;
  - `manifest.totals.wrongSubjectFlags` MUST equal `len(wrong-subject-flags.json)` (BROKEN + non-BROKEN).

## 5. Duplicate rule

- The **same question in different exam years is kept** (not a duplicate).
- Duplicate = same `(subjectCode, examBody, examYear, questionNumber)` **or** same `(normalizedStem, year)`.
- Near-duplicates are only considered within the same year: bigram Jaccard similarity >= `0.85` **and** identical digit/negation signature.

## 6. Past failure modes — do not repeat them

The following were real audit findings on this repo. They are recorded so no future agent repeats them:

1. **Systematic off-by-one/topic misalignment** in tail batches (notably `PHY-tail-part-4`): labels were shifted/misaligned relative to their questions. Always inspect the actual stem + options + verified answer against the taxonomy, never trust batch position or a neighbor's topic.
2. **Same-subject non-BROKEN notes used as a fallback** (52 notes across ECO, ENG, GOV): questions were left in the wrong subject with notes like `"Mathematics: ..."` or `"Home Economics: ..."` instead of being rehomed. Of those 52 notes, 49 were fixed by actually rehoming: 26 ECO Home Economics items to `home-economics`, 6 ENG Mathematics items to `mathematics`, 16 ENG general-knowledge items to their real subjects (AGR/BIO/GOV/CHM/PHY/GEO), and 1 GOV Africa item to `geography`. One corrupt ENG item (`q_eng_0bd28010-d29`) became a canonical `BROKEN: ...` note in its legacy-allowed ENG Vocabulary topic, and 2 notes were cleared after a valid same-subject taxonomy target was chosen (`q_eco_41433268-b0e`, `q_gov_74adf015-817`). Separately, `q_chm_964bc691-5b8` (scurvy) was rehomed from Chemistry to `home-economics` with a new cross-subject note. The applier now rejects same-subject non-BROKEN notes.
3. **Wrong-subject notes that were never actually rehomed** (34 earlier cases): the note existed but the label stayed in the legacy subject. A note is not a fix; the `subjectId`/`topicId`/`subTopicId` must actually move. The applier now requires every non-BROKEN note to be a true cross-subject rehome.
4. **Null subtopics on topics that have subtopics** (48 cases in CHM/PHY/BIO/GOV/MTH tail files): a subtopic is mandatory whenever the topic has any subtopics. The applier now rejects these.
5. **Semantic mis-topics in `CHM-tail-part-5/6`**: Chemical Combination had been left with null subtopics for moles, SI units, significant figures, and the scientific method (after precedent review these were resolved to `T10/S10.01` consistently with existing mole/SI-unit/sig-fig/equation labels, and the scientific-method item was retopicked there); scurvy had been placed under Organic Compounds (moved to Home Economics > Foods and Nutrition > Nutrition and health); a missing-graph melting question had been labeled normally (now `BROKEN`); thermite had been left under Chemical Combination (moved to Metals > Aluminium); hard-water items were split across `Chemistry and Industry` and `Solubility` (consolidated under Metals > Alkaline-earth metals); the “hydrocarbons except” item was under `Alkanoates` (moved to Aliphatic hydrocarbons). Always check concept-level fit and precedents, not just keywords.
6. **Missing-reference questions shipped as answerable**: `q_chm_9e5bd025-a57` (missing melting graph/table), `q_phy_373bc311-968` (“the shell above” with no diagram/passage/asset), and `q_gov_745505ac-1d0` (stem fragment with unrelated globalisation options and nonsensical answer) were marked `BROKEN: ...`. Missing assets are never invented.
7. **Garbled-option item**: `q_eng_0bd28010-d29` (“king of pop”) has options where B contains `"King Sunny Ade\nC Michael Jackson"`, D is `"C"`, and there is no verified answer. It stays in ENG `Vocabulary` (zero subtopics, null `subTopicId`) with a `BROKEN: ...` note; it is not a Music rehome because the item itself is corrupt.
8. **English general-knowledge items** were initially hidden under English comprehension topics with notes. They belong in their real subjects (AGR, BIO, CHM, PHY, GOV, GEO, etc.) with non-BROKEN rehome notes.
9. **Applier validation gaps** allowed null subtopics and same-subject notes. These are now hard validation errors; do not weaken them to make a batch pass.
10. **Remote tail-label audit (10 files, 1,500 OBJ records)**: the newly pulled tail label files still contained 26 null subtopics on subtopic-bearing topics (5 BIO, 1 CRS, 3 GOV, 3 MTH, 14 PHY), 48 items that needed `BROKEN` (wrong verified keys, duplicate correct options, truncated/garbled stems or options, missing tables/documents, ambiguous "all except" items), and 3 ECO items that actually belong to Home Economics. All were fixed by the main agent in the same pass. The 3 Home Economics rehomes follow the existing `Home Economics: ...` note pattern with an actual `subjectId`/`topicId`/`subTopicId` move. Two lessons: (a) audit helpers can cap option display strings around 80 chars — always check the raw question JSON before calling an option truncated; (b) some CRS source batches (`CRS-batch-005/006`) append semantically neutral filler words (`there`/`fully`) to option ends; the 95 labelled items affected in `CRS-tail-part-4/5` (62 + 33) remain answerable, so do not rewrite option text or bulk-mark them BROKEN without a specific ambiguity.
11. **Deferred GEO chunk (first 100 unlabeled OBJ items)**: hand-labeled all 100 IDs in `.labeling-work/decisions/w2-obj-GEO-000-099.tsv` (expanded via explicit IDs, not index positions). Added 5 canonical `BROKEN` notes (`q_geo_044b609c-607` garbled temperature options / explanation contradicts key; `q_geo_6e51b7e9-d61` assertion stem with no explicit question and mismatched explanation; `q_geo_d70910e9-245` missing River Obe map; `q_geo_92b7f965-a01` population-density figures inconsistent with all options; `q_geo_41aa22fd-031` missing contour map) and 1 true rehome (`q_geo_b65001ed-e99` GDP definition -> Economics `T11/S11.01`, note `Economics: GDP definition`). Kept the clear-answer generated-template items normal, matching accepted-template precedent. GEO backlog remains 0 unlabeled OBJ items.

## 7. Current audited state (2026-12-31)

At the last audited state:

- Labels: **138,069 total** = **137,972 OBJ** + **97 theory**.
- Remaining: **23,474 OBJ** + **7,647 theory**.
- Flags: **3,673** = **1974 BROKEN** + **1699 non-BROKEN**.
- `crossSubjectRehomed` = **1699** = length of `rehome-log.json`.
- If these numbers change legitimately after new manual labeling, trust the applier output/manifest and update this section in the same commit rather than editing numbers blindly.

## 8. Mandatory verification before committing label work

Run from the repo root (`exam-vault-pipeline`):

```bash
git status --short
git log --oneline -5
python3 scripts/apply-manual-labels-v2.py
git diff --stat
```

The applier must exit 0 with validation passing. Confirm the printed flag and rehome counts match `wrong-subject-flags.json` / `rehome-log.json` and `manifest.json`. Commit label edits together with the applier's regenerated batch/manifest/log files. Keep the working tree clean of temporary helpers and `__pycache__`.
