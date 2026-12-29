# Cleaned & Frozen Exam Vault JSON Export

This directory is a **frozen, harvester-isolated snapshot** of the cleaned, deduplicated, and enriched past questions. Automated GitHub Actions harvester runs write only to `vault/` and will **not** modify files here.

## Contents
- [`manifest.json`](./manifest.json) — Master index with totals and per-subject batch file paths.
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
  "appearances": [{ "examBody": "JAMB", "examYear": 2018, "questionNumber": 14, "institutionCode": "", "sourceId": "..." }],
  "verifiedAnswer": "B",
  "explanationMd": ""
}
```

To regenerate this export intentionally after future cleaning runs:
```bash
npm run export-cleaned
```
