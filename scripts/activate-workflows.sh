#!/usr/bin/env bash
set -euo pipefail
mkdir -p .github/workflows
cp -f workflows/ingest-exams.yml .github/workflows/ingest-exams.yml
git rm -rf workflows 2>/dev/null || rm -rf workflows
git add .github/workflows/ingest-exams.yml
git commit -m "ci: bind CRAWL_PROXY_POOL secret into GitHub Actions harvester" || true
git push origin main
gh workflow run ingest-exams.yml
echo "✅ CRAWL_PROXY_POOL workflow synced to GitHub Actions (100% cloud execution — zero local crawling)!"
