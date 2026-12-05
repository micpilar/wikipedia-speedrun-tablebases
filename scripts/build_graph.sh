#!/usr/bin/env bash
# Build graph/{titles,pageids,forward,reverse}.bin from the verified dumps.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DUMPS="${DUMPS:-$ROOT/dumps}"
GRAPH="${GRAPH:-$ROOT/graph}"
WIKI="${WIKI:-enwiki}"
THREADS="${THREADS:-$(nproc)}"
DATE="$(sed -n 's/^snapshot=//p' "$DUMPS/SNAPSHOT" 2>/dev/null || true)"
if [[ -z "${DATE}" ]]; then
  DATE="$(grep -oE "${WIKI}-[0-9]{8}-page\.sql\.gz" "$DUMPS/${WIKI}-latest-md5sums.txt" 2>/dev/null | head -1 | cut -d- -f2 || true)"
fi
if [[ -z "${DATE}" ]]; then
  echo "cannot determine dump date; pass DATE=YYYYMMDD" >&2
  exit 1
fi

mkdir -p "$GRAPH" "$ROOT/logs"
cd "$ROOT"
make -j"$THREADS"
LOG="${LOG:-$ROOT/logs/build.log}"
echo "building graph for snapshot $DATE with $THREADS threads; log: $LOG"
./wtb build --dumps "$DUMPS" --out "$GRAPH" --threads "$THREADS" --date "$DATE" \
  --prefix "$WIKI" \
  2>&1 | tee -a "$LOG"
