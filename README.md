# Exam Vault Autonomous Harvester (Zero-AI, Zero-API-Key, 100% GitHub-Native)

Autonomous question-data harvester for **JAMB, WAEC, NECO, NABTEB, JUPEB, IJMB, Post-UTME, and global academic corpora** running on **public-repo GitHub Actions (`ubuntu-latest`)** with **zero external secrets or paid AI keys**.

Instead of using LLMs to OCR paper books or invent answers, this engine **directly harvests existing digitized past questions, their published answer keys, published explanations, shared reading passages, and attached diagram images**, deduplicates clones deterministically in pure TypeScript, and commits everything into sharded JSONL + WebP + SQL files inside `vault/`.

---

## 7 Core Zero-Key Harvesters (`scripts/harvesters/`)

1. **Expanded Open GitHub Question-Bank Matrix + Git-Tree Crawler (`scripts/harvesters/github-repos.ts`):**
   - **Direct Multi-MB Vaults (43 files):** Pulls complete JSON banks across `VicThagOd/Campus-Guide` (13 full JAMB subject vaults + prescribed literature novel bank with solutions and diagram URLs), `zero7065/Exampadi` (`master-bank/jamb.json`, `waec.json`, `neco.json`, `postutme.json` + 9 subject seed batches), `Fuhad912/ThinkRight` (15 subjects), and `Tolu23456/Naija_Academy`.
   - **Recursive Git-Tree Crawlers (500+ files via built-in `GITHUB_TOKEN`):** Walks `abasiono23/Knowzoneai` (180+ JAMB, WAEC & NECO paper packs), `sam-oye/questions` (~200+ year-by-year 1980–2023 JAMB & WAEC `.json` and static Python-dict `.py` files parsed without `eval`), `VicThagOd/Campus-Guide` Post-UTME faculty screening batches, `miwas1/Ossuary`, **Wave 6** `EvulineMichael/JUPEB-Question-Bank` (`data/**/*.json` → JUPEB/JAMB/IJMB objective + essay + model answers + data tables), and `abdulrazaqafolarin-droid/jupebstudyguide` (`JAMB/By_Subject/*.txt` strict `Q#. [ID ...]` parser).
   - **Continuous GitHub Discovery:** Paginated repo/code search with cursor parking on 401/403/429 rate limits and 7-day rescan windows for new Nigerian exam repositories and question files.
2. **Nigerian Scholars Crawler (`scripts/harvesters/nigerian-scholars.ts`):** Crawls `nigerianscholars.com/past-questions/{subject}/` listings and `/question/{id}/` detail pages across 16 subject slugs for JAMB, WAEC, NECO, and Post-UTME screenings.
3. **Passnownow WP-JSON & HTML Exercise Harvester (`scripts/harvesters/passnownow.ts`):** Queries Passnownow's public WordPress REST API (`/wp-json/wp/v2/posts`, with HTML archive fallback) to extract free senior-secondary (`SS1–SS3` / WAEC / JAMB) multiple-choice assessment blocks and answer keys while filtering out JSS notes and skipping paywalled member routes.
4. **ASSURE WASSCE / NECO / JAMB Readiness Harvester (`scripts/harvesters/assure-ng.ts`):** Pulls full 50-question objective Readiness Assessment & Practice Test posts directly from `assure.ng/wp-json/wp/v2/posts` across WASSCE, NECO, and JAMB streams.
5. **Public Classroom Archive Harvester (`scripts/harvesters/public-classroom.ts`):** Uses the `myschool.ng/api/web/v1/classroom/{subject}` JSON API across 37 subjects with targeted **NECO**, **WAEC theory**, **WAEC/JAMB 2025**, and missing-subject all-years streams; proxy-aware fetching, strict valid-empty vs WAF/error handling, and cursor backoff.
6. **HuggingFace Global Exams + African-Language MMLU Harvester (`scripts/harvesters/global-exams.ts`):** Deterministic parquet harvesters for 39+ global academic sources plus **Wave 6** `CohereLabs/Global-MMLU` (`ha`, `ig`, `yo`, `sw`, `am`, `mg`, `ny`, `sn`, `so`), `openai/MMMLU` (`YO_NG`, `SW_KE`), and `masakhane/afrimmlu` (`hau`, `ibo`, `yor` + African languages), queued after Nigerian sources so the pipeline never idles.
7. **Inbox JSON/JSONL Dump Importer (`scripts/harvesters/inbox-files.ts`):** Drop any raw `.json` or `.jsonl` dump into `inbox/` and it is normalized, deduplicated, and merged automatically.

## Continuous Self-Relay & Cursor Circuit Awareness

Harvest legs self-relay with `scripts/monitor-watchdog.ts`: any runnable active cursor keeps the loop alive, zero-yield streaks progressively stretch the break (60s → up to 900s) instead of hard-stopping, and host circuits park cursors as `blocked` with retry timestamps (`scripts/lib/cursor-state.ts`) so the pipeline neither spins on dead hosts nor stalls while work exists.

## Deterministic Zero-AI Clone Deduplication (`scripts/lib/dedupe.ts`)

* **SHA-256 Normalized Exact Match** + **64-bit FNV-1a Shingle SimHash & Jaccard Check** (`vault/fingerprints/{SUBJECT}-001.jsonl`).
* **Strict Number & Negation Signature Guard:** Keeps questions separate whenever numerical values (`20 m/s` vs `30 m/s`) or negation words (`NOT`, `EXCEPT`, `NEVER`) differ.

## Activate Workflows Once (1 Command)

Because GitHub blocks third-party MCP OAuth tokens from writing directly to `.github/workflows/`, run the included mover script once:

```bash
git clone https://github.com/paulomobude-cell/exam-vault-pipeline.git
cd exam-vault-pipeline
bash scripts/activate-workflows.sh
```

Then click **Actions → Exam Vault Harvester (Zero API Keys) → Run workflow** (you can run `all` or select an individual adapter from the dropdown).
