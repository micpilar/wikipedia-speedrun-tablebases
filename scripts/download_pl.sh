#!/usr/bin/env bash
# Download and MD5-verify the Polish Wikipedia dumps (~1.0 GB compressed).
#
#   scripts/download_pl.sh              # 2026-12-01 snapshot
#   WIKI_DATE=20261201 scripts/download_pl.sh
#
# Writes dumps-pl/SNAPSHOT; safe to re-run, curl resumes partial files.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATE="${WIKI_DATE:-20261201}"

echo "Polish Wikipedia dump $DATE -> $ROOT/dumps-pl"
echo "expected download: about 1.04 GB"
echo

WIKI=plwiki WIKI_DATE="$DATE" "$ROOT/scripts/download.sh" "$ROOT/dumps-pl"

echo
echo "DONE: Polish dumps verified in $ROOT/dumps-pl"
du -sh "$ROOT/dumps-pl"
