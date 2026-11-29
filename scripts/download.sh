#!/usr/bin/env bash
# Download and verify the English Wikipedia SQL dumps used by the tablebase.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DUMPS="${1:-$ROOT/dumps}"
BASE="https://dumps.wikimedia.org/enwiki/latest"
UA="WikipediaSpeedrunTablebase/1.0 (research; local build)"
FILES=(
  enwiki-latest-page.sql.gz
  enwiki-latest-redirect.sql.gz
  enwiki-latest-linktarget.sql.gz
  enwiki-latest-pagelinks.sql.gz
)

mkdir -p "$DUMPS"
cd "$DUMPS"

echo "== downloading checksum list =="
curl -fsSL --retry 10 --retry-delay 5 -A "$UA" -o enwiki-latest-md5sums.txt \
  "$BASE/enwiki-latest-md5sums.txt"

DATE="$(grep -oE 'enwiki-[0-9]{8}-page\.sql\.gz' enwiki-latest-md5sums.txt | head -1 | cut -d- -f2)"
if [[ -z "${DATE}" ]]; then
  echo "could not determine snapshot date" >&2
  exit 1
fi
echo "snapshot date: $DATE"

for f in "${FILES[@]}"; do
  echo "== $f =="
  curl -fL -C - --retry 10 --retry-delay 5 -A "$UA" -o "$f" "$BASE/$f"
  expected="$(grep -E "enwiki-${DATE}-${f#enwiki-latest-}" enwiki-latest-md5sums.txt | awk '{print $1}' | head -1)"
  actual="$(md5sum "$f" | awk '{print $1}')"
  if [[ -z "$expected" || "$expected" != "$actual" ]]; then
    echo "checksum mismatch for $f: expected '$expected', got '$actual'" >&2
    exit 1
  fi
  echo "ok $f ($(stat -c%s "$f") bytes)"
done

{
  echo "snapshot=$DATE"
  echo "downloaded_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  for f in "${FILES[@]}"; do
    echo "$f $(stat -c%s "$f") $(md5sum "$f" | awk '{print $1}')"
  done
} > SNAPSHOT

echo "wrote $DUMPS/SNAPSHOT"
