# Read-only `eduprep-db` Question snapshots

`eduprep-live-2026-12-30.jsonl.gz` is a compressed JSONL snapshot of the entire live `Question` table, built for local Wave 3 deduplication without repeated D1 reads.

## Snapshot facts

- Captured: `2026-12-30` (read-only Cloudflare D1 export of `Question`; **no writes to `eduprep-db`**).
- Rows: **119,049**
- Fields per line: `id`, `normText`, `yearAppeared`, `sourceUrl`, `examBody`, `isPublic`, `rejectReason`, `subjectId`
- `normText`: HTML-stripped `questionHtml`, lowercased, Unicode-preserving alphanumeric normalization (Arabic and other non-Latin stems are retained).
- File size: `5,978,065` bytes
- SHA-256: `53f55456be3217c35c147b1946956817779447873903b1d77644104329ba51bb`

Row categories used by `scripts/build-wave3-clean.py`:

| Category | Rows | Definition |
| --- | ---: | --- |
| `live_public` | 46,508 | `isPublic = 1`, no reject reason, not `exam-vault:` |
| `wave1_imported_pool` | 68,591 | `sourceUrl LIKE 'exam-vault:%'` (imported pool: needs answer / `isPublic = 0`) |
| `rejected` | 3,942 | `rejectReason IS NOT NULL`, not `exam-vault:` |
| `live_private_other` | 8 | remaining private, unrejected rows |
| **Total** | **119,049** | |

The snapshot is intentionally stem-only (no options, answers, explanations, diagrams, or teacher notes) and is only used to detect exact and same-year near duplicates.

## Refresh (read-only)

Run the D1 **export** (read-only) from the EDUPREPNG API directory, then build the local snapshot from the exported SQLite database:

```bash
cd /Users/macboook/PROJECTS/Recent/EDUPREPNG/apps/api
wrangler d1 export eduprep-db --remote --skip-confirmation \
  --table Question --no-schema --output=/tmp/eduprep-question.sql
```

Import into a local SQLite file (creating the `Question` table first; `wrangler d1 export --no-schema` emits only `INSERT` statements), then run from this repo:

```bash
python3 scripts/export-eduprep-snapshot.py /tmp/eduprep-live.sqlite \
  snapshots/eduprep-live-YYYY-MM-DD.jsonl.gz
```

If the new snapshot filename changes, update `EDUPREP_LIVE_SNAP` (default in `scripts/build-wave3-clean.py`).

## How Wave 3 uses it

`scripts/build-wave3-clean.py` loads the snapshot and drops any Wave 3 survivor that matches the live bank in the same exam year by:

- exact `(normText, yearAppeared)`, or
- near-duplicate: bigram Jaccard >= 0.85 **and** identical digit/negation signature.

A question with the same normalized stem in a **different** exam year is kept as net-new. Verified Wave 3 result: **894** net-new questions (883 OBJ + 11 Theory/Practical) with **0** exact or near-duplicate overlaps remaining against the snapshot or Wave 1 + Wave 2 exports.
