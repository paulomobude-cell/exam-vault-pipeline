#!/usr/bin/env bash
set -euo pipefail
mkdir -p .github/workflows
git mv -f workflows/*.yml .github/workflows/
rmdir workflows 2>/dev/null || true
git commit -m "ci: activate hourly GitHub Actions workflows"
git push origin main
gh workflow run ingest-exams.yml || true
echo "✅ Hourly workflows activated in .github/workflows/ and first run triggered!"
