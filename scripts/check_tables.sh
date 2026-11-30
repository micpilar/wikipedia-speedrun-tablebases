#!/usr/bin/env bash
# Verify generated tablebases with the BFS optimality check.
#
#   scripts/check_tables.sh          # check 20 random endings
#   N=100 scripts/check_tables.sh    # check 100
#   ALL=1 scripts/check_tables.sh    # check every generated ending
#
# Each check scans the whole graph, so this is intentionally a spot check by
# default.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
N="${N:-20}"
ALL="${ALL:-0}"

mkdir -p index
./wtb index --graph graph --endings endings --out index/endings.tsv

mapfile -t titles < <(tail -n +2 index/endings.tsv | cut -f3)
if [[ ${#titles[@]} -eq 0 ]]; then
  echo "no tablebases found under endings/" >&2
  exit 1
fi

if [[ "$ALL" == "1" ]]; then
  selected=("${titles[@]}")
else
  mapfile -t selected < <(printf '%s\n' "${titles[@]}" | shuf -n "$N")
fi

fail=0
for t in "${selected[@]}"; do
  if ./wtb probe --end "$t" --check >/dev/null 2>&1; then
    echo "OK   $t"
  else
    echo "FAIL $t"
    fail=$((fail + 1))
  fi
done
echo "checked ${#selected[@]} endings, failures=$fail"
exit $((fail > 0))
