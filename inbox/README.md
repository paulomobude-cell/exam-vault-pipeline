# PDF Scan Inbox (100% GitHub-Native)

Drop scanned past-question PDFs directly into this `inbox/` folder (or upload PDFs larger than 95 MB up to **2 GB** as assets on a GitHub Release tagged `raw-scans` in this repository).

## Auto-Parsed Filename Convention

Use double underscores (`__`) so the GitHub Action automatically detects exam body, subject, variant/institution, and booklet slug without manual config:

- `inbox/JAMB__PHY__MAIN__1978-2026-compendium.pdf`
- `inbox/WAEC__CHM__MAY_JUNE__1988-2026.pdf`
- `inbox/NECO__BIO__INTERNAL__2000-2026.pdf`
- `inbox/POST_UTME__ENG__UNILAG__2006-2026-sciences.pdf`

## What Happens Next Automatically

1. Pushing a PDF to `inbox/*.pdf` immediately triggers **Exam Vault Ingestion** on GitHub's free `ubuntu-latest` runner.
2. Pages are rasterized, converted to Markdown + KaTeX (`$...$`), diagrams cropped to `vault/assets/{SUBJECT}/*.webp`, duplicate clones merged via sharded Int8 vector indexes in `vault/vectors/`, and STEM answer keys verified via Python execution.
3. Once a booklet reaches 100%, the runner archives the original PDF onto the repo's `raw-scans-archive` GitHub Release (keeping up to 2 GB/file stored free on GitHub while keeping `git clone` fast) and removes the raw PDF from `inbox/`.
