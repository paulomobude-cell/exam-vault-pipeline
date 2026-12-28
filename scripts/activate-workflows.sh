#!/usr/bin/env bash
set -euo pipefail
mkdir -p .github/workflows
git mv -f workflows/*.yml .github/workflows/
rmdir workflows 2>/dev/null || true
git commit -m "ci: activate GitHub Actions workflows"
git push origin main
echo "✅ Workflows activated in .github/workflows/!"
