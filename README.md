# Exam Vault Autonomous Harvester (Zero-AI, Zero-API-Key, 100% GitHub-Native)

Autonomous question-data harvester for **JAMB, WAEC, NECO, and Post-UTME** archives running on **public-repo GitHub Actions (`ubuntu-latest`)** with **zero external secrets or paid AI keys**.

Instead of using LLMs to OCR paper books or invent answers, this engine **directly harvests existing digitized past questions, their published answer keys, published explanations, shared reading passages, and attached diagram images**, deduplicates clones deterministically in pure TypeScript, and commits everything into sharded JSONL + WebP + SQL files inside `vault/`.

---

## 6 Built-In Zero-Key Harvesters (`scripts/harvesters/`)

1. **Expanded Open GitHub Question-Bank Matrix + Git-Tree Crawler (`scripts/harvesters/github-repos.ts`):**
   - **Direct Multi-MB Vaults (43 files):** Pulls complete JSON banks across `VicThagOd/Campus-Guide` (13 full JAMB subject vaults + prescribed literature novel bank with solutions and diagram URLs), `zero7065/Exampadi` (`master-bank/jamb.json`, `waec.json`, `neco.json`, `postutme.json` + 9 subject seed batches), `Fuhad912/ThinkRight` (15 subjects), and `Tolu23456/Naija_Academy`.
   - **Recursive Git-Tree Crawlers (400+ files via built-in `GITHUB_TOKEN`):** Walks `abasiono23/Knowzoneai` (180+ JAMB, WAEC & NECO paper packs), `sam-oye/questions` (~200+ year-by-year 1980–2023 JAMB & WAEC `.json` and static Python-dict `.py` files parsed without `eval`), `VicThagOd/Campus-Guide` Post-UTME faculty screening batches (Engineering, Medicine/Pharmacy, Law/Humanities, Management), and `miwas1/Ossuary`.
2. **Nigerian Scholars Crawler (`scripts/harvesters/nigerian-scholars.ts`):** Crawls `nigerianscholars.com/past-questions/{subject}/` listings and `/question/{id}/` detail pages across 16 subject slugs for JAMB, WAEC, NECO, and Post-UTME screenings.
3. **Passnownow WP-JSON & HTML Exercise Harvester (`scripts/harvesters/passnownow.ts`):** Queries Passnownow's public WordPress REST API (`/wp-json/wp/v2/posts`, with HTML archive fallback) to extract free senior-secondary (`SS1–SS3` / WAEC / JAMB) multiple-choice assessment blocks and answer keys while filtering out JSS notes and skipping paywalled member routes.
4. **ASSURE WASSCE / NECO / JAMB Readiness Harvester (`scripts/harvesters/assure-ng.ts`):** Pulls full 50-question objective Readiness Assessment & Practice Test posts directly from `assure.ng/wp-json/wp/v2/posts` across WASSCE, NECO, and JAMB streams.
5. **Public Classroom Web Crawler (`scripts/harvesters/public-classroom.ts`):** Crawls paginated `myschool.ng/classroom/{subject}` archives across 19 subjects and 4 exam filters (`jamb`, `waec`, `neco`, `post-utme`), downloading attached diagrams to WebP.
6. **Inbox JSON/JSONL Dump Importer (`scripts/harvesters/inbox-files.ts`):** Drop any raw `.json` or `.jsonl` dump into `inbox/` and it is normalized, deduplicated, and merged automatically.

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
