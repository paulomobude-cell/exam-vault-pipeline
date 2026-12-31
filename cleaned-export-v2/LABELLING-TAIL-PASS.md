# Wave 2 labelling — tail pass rules and audit notes

**Read `/AGENTS.md` before touching labels.** This file records tail-pass conventions and the hard-won audit lessons. It does not replace `AGENTS.md`.

## Hard rules (summary)

- Wave 2 OBJ is hand-labelled; **zero AI / zero API keys / zero automated classification**. Helpers may search/read/dump, never classify.
- Never label an id that already has a line in `labels/*.jsonl` (both `-part-N` and `-tail-part-N`).
- Validate every `(subjectId, topicId, subTopicId)` against `cleaned-export/eduprep-taxonomy-snapshot.json`.
- **If the topic has subtopics, `subTopicId` must be non-null and valid.** Null is legal only for legacy zero-subtopic topics (e.g. ENG `Vocabulary`). Prefer modern topics with subtopics.
- **Wrong-subject questions go to the correct subject and carry a non-BROKEN `wrongSubject` note** (e.g. `"Home Economics: nutrition"`, `"Mathematics: statistics/bar chart"`). A note without actually moving the taxonomy fields is not a fix.
- **Same-subject non-BROKEN notes are forbidden.** If a label stays in its legacy subject, `wrongSubject` must be `null`. The applier rejects same-subject non-BROKEN notes.
- **BROKEN notes use `BROKEN: <reason>`** for missing diagrams/passages/tables, garbled options, truncated stems, etc. Never fabricate missing source material. A BROKEN note does not authorize a cross-subject move; keep the item in its legacy allowed subject with the best valid taxonomy.
- **Do not run helpers/readers while the applier rewrites files, and never run two appliers at once.** Only the main agent writes label files. Re-check `git status`/`git log` before edits and commits because another harness may have pushed/committed.
- Manual edits belong in `labels/*.jsonl`. Run `python3 scripts/apply-manual-labels-v2.py` afterwards to regenerate batches, `manifest.json`, `rehome-log.json`, and `wrong-subject-flags.json`.

## Tail file layout

- Tail files: `{SUBJ}-tail-part-{N}.jsonl` (do not collide with head-first `{SUBJ}-part-{N}.jsonl`).
- Record shape: `id, subjectId, topicId, subTopicId, wrongSubject`.
- `scripts/apply-manual-labels-v2.py` globs all `labels/*.jsonl`; theory labels live in `labels/THEORY.jsonl` and ids are resolved against both `batches/*.json` and `theory/theory-questions.json`.
- For live coverage/counts trust `manifest.json` and the label files; earlier hard-coded position lists in this file were stale and were removed. When head-first and tail passes meet, that subject is done.

## ENG tail conventions (preserved)

- set-text, character, plot, poem-title questions -> Comprehension and Summary > Approved Reading Text.
- "the underlined is an example of", "X refers to", figures of speech in an extract -> Comprehension and Summary > Comprehension of words, phrases, clauses, sentences, figures of speech and idioms as used in the passages.
- whole-extract inference, tone and mood -> Comprehension and Summary > Comprehension of the whole or part of each passage.
- numbered cloze gaps like (42) (46) (47) -> Comprehension and Summary > Each of the three passages to be set (one will be a cloze test).
- synonym/antonym/word-choice items -> Lexis and Structure > Synonyms / Antonyms; idioms and figurative usage -> Ordinary usage, figurative usage and idiomatic usage.
- concord, tense, degree, question tags -> Mood, tense, aspect, number, agreement/concord, degree and question tags.
- clause, reported-speech, word-order gaps -> Clause and sentence patterns; preposition and pronoun choices -> Word classes and their functions.
- stress -> Oral Forms > Word stress; rhyme -> Rhymes; vowel sound -> Vowels; silent letters -> Consonants.
- general-knowledge items with no language content are **not** English: rehome to the real subject with a non-BROKEN note (or mark BROKEN if the item itself is corrupt). Do not leave them under a generic English fallback.

## Audit incident log (do not repeat)

1. **`PHY-tail-part-4` misalignment**: a block of labels was systematically offset from its stems; fixed by relabeling from the actual stems/options/answers. Always read the full question, not just its position.
2. **52 same-subject non-BROKEN notes** (ECO 27, ENG 23, GOV 2): notes were used instead of rehomes. Of those, 49 were fixed by actually rehoming, 1 became canonical BROKEN, and 2 notes were cleared:
   - 26 ECO Home Economics items rehomed to `home-economics` across nutrition/first aid/home management/consumer education/heat transfer/stain removal/food preservation/sewing/food labels/food safety/craft/cleaning;
   - 6 ENG Mathematics items rehomed to `mathematics`;
   - 16 ENG general-knowledge items rehomed to AGR/BIO/GOV/CHM/PHY/GEO;
   - 1 GOV Africa-count item rehomed to `geography`;
   - 1 corrupt ENG item (`q_eng_0bd28010-d29`) converted to a `BROKEN: ...` note under legacy-allowed ENG Vocabulary;
   - 2 notes cleared after valid same-subject relabels (`q_eco_41433268-b0e`, `q_gov_74adf015-817`).
   Separately, 1 CHM scurvy item (`q_chm_964bc691-5b8`, previously no note) was rehomed to `home-economics` with a new cross-subject note.
3. **34 earlier wrong-subject notes that never actually moved** the label. Current invariant: every non-BROKEN note must be a true cross-subject rehome; the applier enforces this.
4. **48 null subtopics on topics that have subtopics** across CHM/PHY/BIO/GOV/MTH tail files; all filled. Applier now rejects this.
5. **CHM-tail-5/6 semantic audit**:
   - `Chemical Combination` nulls for moles, SI units, significant figures, and the scientific-method item were all resolved to `T10/S10.01` following existing precedents for moles/SI units/sig figs/equations (the scientific-method item was retopicked from Separation to Chemical Combination per `q_chm_c6bcce1f-37b`, `q_chm_0743162e-040`);
   - scurvy had been placed under Organic Compounds (now Home Economics > Foods and Nutrition > Nutrition and health);
   - missing-graph melting question had been labeled normally (now `BROKEN: ...`);
   - thermite reaction had been left under Chemical Combination (now Metals > Aluminium, matching `q_chm_8d04c9d7-9f0`);
   - hard-water items were split across Chemistry and Industry/Solubility (now consolidated under Metals > Alkaline-earth metals, matching calcium-hardness precedents);
   - hydrocarbons-except item was under Alkanoates (now Organic Compounds > Aliphatic hydrocarbons);
   - `q_chm_51ef2a06-5d1` (“which pair can form a higher oxide?”) mapped to Non-metals > Oxides of nitrogen as the closest subtopic (answer pair spans S and N oxides);
   - remaining semantic audit fixes: pressure `P=F/A` items moved to Pressure > Definition of atmospheric pressure; balloon/upthrust/flotation items to Liquids At Rest; loudspeaker sound-production to Waves > Production and Propagation; echoes to Waves > Reflection/refraction/diffraction/plane polarization; secondary thickening to Internal structure of a flowering plant; ecosystem solid component to Symbiotic interactions > Nutrient cycling; food-storage aim to Biotechnology > Application of Biotechnology.
6. **Missing-reference items marked BROKEN**: melting graph (`q_chm_9e5bd025-a57`), “the shell above” projectile (`q_phy_373bc311-968`), and the three-regions stem fragment (`q_gov_745505ac-1d0`).
7. **King-of-pop** (`q_eng_0bd28010-d29`) has garbled options and no verified answer; it stays in ENG `Vocabulary` (zero subtopics, null `subTopicId`) with `BROKEN: ...` and is not rehomed to Music.
8. **Applier validation tightened**: null subtopics on topics with subtopics, same-subject non-BROKEN notes, malformed BROKEN notes, and silent cross-subject placement now fail validation. `rehome-log.json` now contains exactly the true cross-subject rehomes and matches `manifest.totals.crossSubjectRehomed`.
9. **Remote 10-file audit (1,500 OBJ records)**: 77 manual fixes across the newly pulled tail files.
   - 26 null subtopics filled on subtopic-bearing topics: 5 BIO, 1 CRS, 3 GOV, 3 MTH, 14 PHY.
   - 48 items marked `BROKEN: ...`: 7 MTH (wrong keys/malformed radical/missing modal table), 11 COM (missing "above document" plus wrong keys for AIDA, ECOWAS, Not Negotiable, issuing house, place utility, specialization, commerce definitions; duplicate division options; cheque/barter ambiguity), 4 ECO (missing budget table, truncated option, cartel quota key, truncated average-product option), 12 GOV (wrong AU/NEPAD/ECOWAS/Zikist keys, malformed rule-of-law stem, ambiguous ICPC/EFCC and all-except items, authority/legitimacy), 3 CHM (thiosulfate oxidation number, balanced-equation law, zinc vs iron/copper), 3 BIO (garbled fossil-fuel options, duplicate tissue definitions, dual nitrogen-cycle roles), 3 PHY (g=10/9.8 weight, duplicate wavelength options), and 5 CRS (wrong Joshua/Caleb, Bethany, Paul, headless David/Uriah stem, Elijah/Gehazi stem).
   - 3 ECO items rehomed to `home-economics` with non-BROKEN notes: spinach vegetable (`Foods and Nutrition > Nutrition and health`), chin-chin snack (`Meal planning > Snacks and beverages`), ironing removes wrinkles (`Laundry and care of clothes > Washing and finishing process`).
   - Audit display caveat: helper/audit option strings can be capped near 80 chars; verify raw question JSON before flagging truncation. Re-checked non-issues include `q_chm_bf7b3d4d-195`, `q_gov_6a29eeb3-131`, `q_gov_4996fc0c-002`, `q_gov_3af97498-174`, `q_gov_3db2c3cf-ff3`, `q_gov_1873d6ed-97d`, `q_com_2285c32f-3d9`, `q_crs_2e3a964d-5d5`, `q_eco_5e439eac-093`, `q_eco_de43270c-d57`.
   - CRS source artifact: `CRS-batch-005/006` append stray `there`/`fully` to some options; 95 tail items affected (62 in part 4, 33 in part 5). The suffix is semantically neutral and items remain answerable, so keep labels and do not rewrite text. `q_crs_65a8d6f5-1ff` ("first Gospel") remains under the closest CRS topic because the snapshot has no general-Gospels node.

10. **Deferred GEO chunk (first 100 unlabeled OBJ items)**: all 100 hand-labeled with explicit question IDs (`.labeling-work/decisions/w2-obj-GEO-000-099.tsv`), using existing GEO taxonomy precedents.
   - 5 items marked `BROKEN: ...`: `q_geo_044b609c-607` (garbled temperature options, explanation contradicts verified key), `q_geo_6e51b7e9-d61` (assertion stem with no explicit question and mismatched explanation), `q_geo_d70910e9-245` (missing River Obe map), `q_geo_92b7f965-a01` (population-density arithmetic inconsistent with all options), `q_geo_41aa22fd-031` (missing contour map).
   - 1 true rehome: `q_geo_b65001ed-e99` (GDP definition) -> Economics `T11/S11.01`, note `Economics: GDP definition`.
   - Clear-answer generated-template items were kept as normal labels (matching accepted-template precedent); the GEO backlog remains 5,992 unlabeled OBJ items.

## Post-audit snapshot state (2026-12-31)

- Labels: 115,403 total (115,306 OBJ + 97 theory); remaining 46,140 OBJ + 7,647 theory.
- Flags: 3,108 total = 1425 `BROKEN: ...` + 1683 non-BROKEN; `rehome-log.json` has 1683 entries = `crossSubjectRehomed` 1683.
- Deferred GEO chunk labeled: 100 OBJ items added to `GEO-part-1.jsonl`; GEO backlog remaining 0.
