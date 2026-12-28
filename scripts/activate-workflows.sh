#!/usr/bin/env bash
set -euo pipefail
mkdir -p .github/workflows
cp -f workflows/ingest-exams.yml .github/workflows/ingest-exams.yml
git rm -rf workflows 2>/dev/null || rm -rf workflows
git add .github/workflows/ingest-exams.yml
git commit -m "ci: upgrade cron fallback from hourly to every 5 minutes (*/5)" || true
git push origin main
gh workflow run ingest-exams.yml
echo "✅ Continuous 1-min self-relay + 5-min dead-man's-switch cron activated!"
