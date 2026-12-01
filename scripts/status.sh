#!/usr/bin/env bash
# One-screen status: snapshot, graph size, generated endings, recent logs.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "== snapshot =="
cat dumps/SNAPSHOT 2>/dev/null || echo "(no dumps/SNAPSHOT)"
echo
echo "== graph =="
cat graph/meta.txt 2>/dev/null || echo "(no graph yet)"
echo
echo "== sizes =="
du -sh dumps graph endings index site_data 2>/dev/null || true
du -sh archive/* 2>/dev/null || true
echo
echo "== generated tables =="
find endings -name '*.wtd' 2>/dev/null | wc -l
cat index/summary.json 2>/dev/null || true
echo
echo "== diffs =="
find diffs -name '*.wdx' 2>/dev/null | wc -l
cat diffs/summary.json 2>/dev/null || true
echo
echo "== recent build log =="
tail -20 logs/build.log 2>/dev/null || true
echo
echo "== recent generation log =="
ls -t logs/generate-*.log 2>/dev/null | head -1 | xargs -r tail -20
