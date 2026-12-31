# Exam Vault — Agent Rules

Rules and hard-won lessons for anyone (human or AI agent) changing the Exam Vault
pipeline. Read this before touching cleaners, importers, or source parsers.

## Data integrity rules

1. **Zero-AI, zero-fabrication.** Never invent questions, options, answer keys,
   explanations, or diagrams. Only ingest content that is publicly published by
   the source, and keep the source URL in `sourceId`/`sourceUrl`.
2. **Mass-purge guard — never assume a drop is junk.**
   If cleaning, sanitization, or de-duplication would cause a sudden drop in
   canonical questions or appearances (a mass purge), **stop and audit before
   accepting it**:
   - Break the would-be purge down by `sourceId` prefix, subject, and failure
     reason (the cleaner writes this to `vault/ledger/clean-purge-alert.json`
     when the guard trips).
   - Sample the raw records. Ask *why* they fail validation — a missing option
     array or empty answer key is usually an **importer/parser bug**, not bad
     source data. Check the original source (web page or GitHub repo file) to
     see whether the field exists in another shape.
   - Fix the parser, reset/re-harvest the affected source cursors, and verify
     the questions come back complete.
   - Only run with `--allow-large-purge` / `CLEAN_ALLOW_LARGE_PURGE=1` after that
     audit is written down.
   - Precedent: `ogunmuyiwajonathan/jamb-utme-prep-offline` (`alocpack`) stores
     choices in a singular `option: {a,b,c,d}` object. The importer only read
     `options`/`choices`, so 6,535 valid JAMB questions were stored with no
     choices and later purged as "invalid". The drop was reversed only after
     finding and fixing the parser (`scripts/harvesters/github-repos.ts`).
   - The guard lives in `scripts/clean-vault.ts`:
     `MAX_UNATTENDED_PURGE_QUESTIONS = 250`. Exceeding it blocks the clean
     unattended; nothing is deleted and harvesting continues.
3. **Re-harvesting after a parser fix.** Completed cursors are skipped. Use a
   one-time reset guarded by a config revision flag (see `alocpackRepairRev` in
   `scripts/hourly-autotune.ts` / `RuntimeConfig`) so the source is fetched
   again exactly once, then marked completed again.
4. **No silent degradation.** When a run's `newCanonical` or `canonicalQuestions`
   total falls, investigate the cause (purge, broker/parser bug, blocked host,
   dedupe over-merge) before continuing. Do not explain a drop away as "junk"
   without evidence from the raw records and the original source.

## Harvester rules

- Harvester adapters run continuously; every cursor must either produce items,
  complete, or carry a retry-after / circuit so the relay never spins on
  zero-yield work.
- On a WAF/rate-limit block, stop hitting that host for the run and mark its
  remaining cursors with a retry-after (see `ng-qbanks.ts` post-run loop).
- Prefer deterministic per-host pacing over high concurrency; respect public
  sites (Cloudflare-fronted sites need serialized, paced browser fetches).
- SQL batches and telemetry must be rebuilt from the sanitized JSONL vault, not
  patched independently.

## Operational rules

- Remote repo is ~1.7 GiB; `git fetch` can stall. Prefer GitHub REST API
  commits (`scripts`-external helper pattern) and `workflow_dispatch` for
  changes, and keep local worktrees isolated.
- Always verify a fix on live data (run logs, telemetry, manifest) before
  reporting it as done.
