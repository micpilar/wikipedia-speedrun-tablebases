#!/usr/bin/env bash
# Download and verify the English Wikipedia SQL dumps used by the tablebase.
#
#   scripts/download.sh [DUMPS_DIR]                 # current "latest" snapshot
#   WIKI_DATE=20261101 scripts/download.sh [DIR]    # exact archived snapshot
#
# The four files are the minimum needed to rebuild the article link graph.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DUMPS="${1:-$ROOT/dumps}"
WIKI_DATE="${WIKI_DATE:-latest}"
UA="WikipediaSpeedrunTablebase/1.0 (research; local build)"

if [[ "$WIKI_DATE" == "latest" ]]; then
  BASE="https://dumps.wikimedia.org/enwiki/latest"
  PREFIX="enwiki-latest"
  MD5_FILE="enwiki-latest-md5sums.txt"
else
  BASE="https://dumps.wikimedia.org/enwiki/${WIKI_DATE}"
  PREFIX="enwiki-${WIKI_DATE}"
  MD5_FILE="${PREFIX}-md5sums.txt"
fi

TABLES=(page redirect linktarget pagelinks)

mkdir -p "$DUMPS"
cd "$DUMPS"

echo "== downloading checksum list ($WIKI_DATE) =="
curl -fsSL --retry 10 --retry-delay 5 -A "$UA" -o "$MD5_FILE" \
  "$BASE/$MD5_FILE"

SNAPSHOT="$(grep -oE 'enwiki-[0-9]{8}-page\.sql\.gz' "$MD5_FILE" | head -1 | cut -d- -f2)"
if [[ -z "${SNAPSHOT}" ]]; then
  echo "could not determine snapshot date from $MD5_FILE" >&2
  exit 1
fi
if [[ "$WIKI_DATE" != "latest" && "$SNAPSHOT" != "$WIKI_DATE" ]]; then
  echo "requested $WIKI_DATE but checksum list describes $SNAPSHOT" >&2
  exit 1
fi
echo "snapshot date: $SNAPSHOT"

for table in "${TABLES[@]}"; do
  file="${PREFIX}-${table}.sql.gz"
  remote_file="enwiki-${SNAPSHOT}-${table}.sql.gz"
  echo "== $file =="
  curl -fL -C - --retry 10 --retry-delay 5 -A "$UA" -o "$file" "$BASE/$file"
  expected="$(awk -v f="$remote_file" '$2 == f { print $1; exit }' "$MD5_FILE")"
  actual="$(md5sum "$file" | awk '{print $1}')"
  if [[ -z "$expected" || "$expected" != "$actual" ]]; then
    echo "checksum mismatch for $file: expected '$expected', got '$actual'" >&2
    exit 1
  fi
  echo "ok $file ($(stat -c%s "$file") bytes)"
done

{
  echo "snapshot=$SNAPSHOT"
  echo "downloaded_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  for table in "${TABLES[@]}"; do
    file="${PREFIX}-${table}.sql.gz"
    echo "$file $(stat -c%s "$file") $(md5sum "$file" | awk '{print $1}')"
  done
} > SNAPSHOT

echo "wrote $DUMPS/SNAPSHOT"
