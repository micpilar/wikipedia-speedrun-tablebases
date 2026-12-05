#!/usr/bin/env bash
# Generate tablebases for an ending list, then rebuild the manifest.
#
#   scripts/generate.sh endings/vital3.txt [--limit N] [--force]
#
# Existing .wtd files are skipped, so the command is resumable.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENDINGS="${1:?usage: scripts/generate.sh ENDINGS_FILE [extra wtb gen args...]}"
shift || true
GRAPH="${GRAPH:-$ROOT/graph}"
OUT="${OUT:-$ROOT/endings}"
INDEX="${INDEX:-$ROOT/index/endings.tsv}"
THREADS="${THREADS:-$(nproc)}"
DUMPS="${DUMPS:-$ROOT/dumps}"
DATE="$(sed -n 's/^snapshot=//p' "$DUMPS/SNAPSHOT" 2>/dev/null || true)"
DATE="${DATE:-20261101}"

mkdir -p "$OUT" "$ROOT/logs" "$(dirname "$INDEX")"
cd "$ROOT"
LOG="${LOG:-$ROOT/logs/generate-$(basename "$ENDINGS" .txt).log}"
echo "generating endings from $ENDINGS with $THREADS threads; log: $LOG"
./wtb gen --graph "$GRAPH" --endings "$ENDINGS" --out "$OUT" --threads "$THREADS" \
  --date "$DATE" "$@" 2>&1 | tee -a "$LOG"
./wtb index --graph "$GRAPH" --endings "$OUT" --out "$INDEX"
