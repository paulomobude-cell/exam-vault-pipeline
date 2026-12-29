# Cleaned & Frozen Exam Vault JSON Export

This directory is a **frozen, harvester-isolated snapshot** of the cleaned, deduplicated, and enriched past questions. Automated GitHub Actions harvester runs write only to `vault/` and will **not** modify files here.

## Contents
- [`manifest.json`](./manifest.json) — Master index with totals, taxonomy validation metrics, and per-subject batch file paths.
- [`eduprep-taxonomy-snapshot.json`](./eduprep-taxonomy-snapshot.json) — Live snapshot of `eduprep-db` (`Subject`, `Topic`, `SubTopic` tables: 25 subjects, 663 topics, 2,001 subtopics).
- [`grouped-by-topic-index.json`](./grouped-by-topic-index.json) — Full question count breakdown grouped by `Subject → Topic → SubTopic` using exact `eduprep-db` IDs and titles.
- [`passages.json`](./passages.json) — Lookup map of all **673** shared reading passages keyed by `passageId`.
- `batches/{SUBJECT}-batch-{NNN}.json` — **61** JSON batch files (up to 2,000 questions per file), totaling **94,706** unique, 100% capture-verified questions (**92,819** OBJ with 4–5 complete options + **1,887** THEORY) and **129,960** embedded exam appearances.

## Record Schema
Each item in `batches/*.json` is self-contained:
```json
{
  "id": "q_eng_...",
  "subjectCode": "ENG",
  "paperType": "OBJ",
  "stemMd": "...",
  "options": [{ "key": "A", "textMd": "..." }],
  "passageId": "pas_... or null",
  "sectionInstruction": null,
  "assets": [{ "id": "ast_...", "placement": "stem", "repoPath": "vault/assets/...", "width": 400, "height": 300, "altText": "..." }],
  "syllabusTopicSlug": "eng/lexis-structure",
  "difficulty": 2,
  "eduprepTaxonomy": {
    "subjectId": "cmuygfeog0000zqrjn92b9g8s",
    "subjectName": "Use of English",
    "subjectSlug": "use-of-english",
    "topicId": "cmve6bttx00ez2qqabv4gu2ny",
    "topicTitle": "Lexis and Structure",
    "topicSlug": "lexis-and-structure",
    "subTopicId": "cmve6btua00f12qqakid21tnz",
    "subTopicTitle": "Synonyms",
    "matchMethod": "exact_eduprep_match | eduprep_tfidf_classifier",
    "confidence": 0.87
  },
  "appearances": [{ "examBody": "JAMB", "examYear": 2018, "questionNumber": 14, "institutionCode": "", "sourceId": "..." }],
  "verifiedAnswer": "B",
  "explanationMd": ""
}
```

To regenerate this export intentionally after future cleaning runs:
```bash
npm run export-cleaned
```
