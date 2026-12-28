# Exam Vault Autonomous Harvester (Zero-AI, Zero-API-Key, 100% GitHub-Native)

Autonomous question-data harvester for **JAMB, WAEC, NECO, and Post-UTME** archives running on **free public-repo GitHub Actions (`ubuntu-latest`)** with **zero external secrets or paid AI keys**.

Instead of using LLMs to OCR paper books or invent answers, this engine **directly harvests existing digitized past questions, their published answer keys, published explanations, shared reading passages, and attached diagram images**, deduplicates clones deterministically in pure TypeScript, and commits everything into sharded JSONL + WebP + SQL files inside `vault/`.

---

## Zero Secrets Required

* **No `GEMINI_API_KEY` or OpenAI key**
* **No Cloudflare R2 / D1 tokens**
* Runs solely on GitHub's built-in automatic `GITHUB_TOKEN`.

---

## 3 Built-In Harvesters (`scripts/harvesters/`)

1. **Open GitHub Past-Question Datasets (`scripts/harvesters/github-repos.ts`):** Pulls structured JSON question banks across 16+ subjects directly from open Nigerian CBT repositories (`raw.githubusercontent.com`) and normalizes stems, options, published answer keys, explanations, and topics.
2. **Public Classroom Web Crawler (`scripts/harvesters/public-classroom.ts`):** Crawls paginated public subject archives (`JAMB`, `WAEC`, `NECO`, `POST_UTME`) across 19 subjects using `cheerio` (with automatic headless Playwright Chromium fallback if a page presents a JS challenge), grabbing published stems, options, `Correct Option`, published explanations, reading passages, and diagram `<img>` files (converted to WebP in `vault/assets/`). Tracks resumable page cursors in `vault/ledger/cursors.json`.
3. **Inbox JSON/JSONL Dump Importer (`scripts/harvesters/inbox-files.ts`):** Drop any raw `.json` or `.jsonl` dump into `inbox/` and the runner normalizes, deduplicates, and merges it automatically.

## Deterministic Zero-AI Clone Deduplication (`scripts/lib/dedupe.ts`)

* **SHA-256 Normalized Exact Match** + **64-bit FNV-1a Shingle SimHash & Jaccard Check** (`vault/fingerprints/{SUBJECT}-001.jsonl`).
* **Strict Number & Negation Signature Guard:** Never merges two questions if any numerical values (`20 m/s` vs `30 m/s`) or negation markers (`NOT`, `EXCEPT`, `NEVER`) differ.

## Activate Workflows Once (1 Command)

Because GitHub blocks third-party MCP OAuth tokens from writing directly to `.github/workflows/`, run the included mover script once:

```bash
git clone https://github.com/paulomobude-cell/exam-vault-pipeline.git
cd exam-vault-pipeline
bash scripts/activate-workflows.sh
```

Then click **Actions → Exam Vault Harvester (Zero API Keys) → Run workflow** (or let the 4-hour cron drain every subject page automatically).
