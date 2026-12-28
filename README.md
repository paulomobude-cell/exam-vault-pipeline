# Exam Vault Autonomous Ingestion Pipeline (100% GitHub-Native)

Zero-R2, zero-Cloudflare, 100% GitHub-hosted OCR, deduplication, Python-verified answer-key audit, sharded question vault, and live telemetry report for **JAMB, WAEC, NECO, and Post-UTME** archives.

Everything lives inside this repository and runs on **free public-repo GitHub Actions (`ubuntu-latest`)**.

---

## How Everything Fits Inside GitHub (Beating the 100 MB File Limit)

GitHub rejects single files larger than **100 MB** in Git commits. This repo avoids external object storage completely by sharding every artifact automatically:

1. **Sharded NDJSON Vault (`vault/questions/{SUBJECT}-001.jsonl`, `vault/passages/`, `vault/appearances/`, `vault/quarantine/`):** Auto-rolls to `-002.jsonl` at **45 MB** per file—zero binary SQLite merge conflicts, diffable in Git, and scalable past 1,000,000 questions.
2. **Quantized Int8 Vector Index (`vault/vectors/{SUBJECT}-001.bin` + `.meta.jsonl`):** Uses 768-dim `gemini-embedding-001` vectors quantized to signed `Int8` (`768 bytes/question`), auto-rolling at **34.5 MB** (45,000 questions per shard). Scanning 50,000 questions takes under 40 ms in pure Node.js with zero external vector DB.
3. **Cropped Diagrams in Git (`vault/assets/{SUBJECT}/*.webp`):** Cropped via `sharp` at quality 82 (~12–35 KB per diagram) and served directly from the repo / GitHub Pages CDN.
4. **Ready-to-Import SQL Batches (`vault/sql-batches/batch-0001.sql`):** Auto-rolls at **5 MB** per `.sql` file so you can pull or import the vault into any database at any time.
5. **Raw PDF Inbox + Automatic GitHub Release Archiving:**
   - **PDFs under 95 MB:** Drop straight into [`inbox/`](./inbox/) (even via GitHub web drag-and-drop on your phone). Pushing to `inbox/*.pdf` triggers ingestion automatically. Once 100% complete, the Action moves the raw PDF to this repo's **`raw-scans-archive` GitHub Release** and deletes it from `inbox/` so `git clone` stays fast forever.
   - **PDFs over 95 MB (up to 2 GB per file):** Attach them to a GitHub Release tagged **`raw-scans`** in this repo. GitHub Releases store files up to 2 GB each for free and automatically trigger the ingestion workflow.

---

## One-Time Setup (Only 1 Secret Needed)

1. Go to **[Settings → Secrets and variables → Actions](../../settings/secrets/actions)** and add a single repository secret:
   - **`GEMINI_API_KEY`** — Your Gemini API key (powers `gemini-2.5-flash` Vision OCR, `codeExecution` Python answer verification, and `gemini-embedding-001` clone detection).
2. *(Optional)* Go to **[Settings → Pages](../../settings/pages)** and set **Source** to **GitHub Actions** to activate the live web dashboard at `https://paulomobude-cell.github.io/exam-vault-pipeline/` (live counts also update directly in [`VAULT_REPORT.md`](./VAULT_REPORT.md) and **[Issue #1](../../issues/1)** after every run).

---

## Feeding Booklets (Hands-Free)

Name any scanned PDF with double underscores (`EXAM__SUBJECT__VARIANT_OR_INSTITUTION__SLUG.pdf`) and drop it into `inbox/` (or the `raw-scans` Release):

- `inbox/JAMB__PHY__MAIN__1978-2026-compendium.pdf`
- `inbox/WAEC__CHM__MAY_JUNE__1988-2026.pdf`
- `inbox/NECO__BIO__INTERNAL__2000-2026.pdf`
- `inbox/POST_UTME__ENG__UNILAG__2006-2026-sciences.pdf`

If a 900-page compendium hits the 285-minute safe checkpoint before GitHub's 6-hour runner limit, it commits all extracted pages + vectors to `main` and **auto-dispatches the next continuation run** via `gh workflow run` until the booklet reaches 100%.
