#!/usr/bin/env bash
# Download and verify the MediaWiki SQL dumps used by a tablebase.
#
#   scripts/download.sh [DUMPS_DIR]                 # current enwiki "latest"
#   WIKI=plwiki scripts/download.sh [DIR]           # another language/project
#   WIKI=plwiki WIKI_DATE=20261201 scripts/download.sh [DIR]
#
# The four files are the minimum needed to rebuild the article link graph.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DUMPS="${1:-$ROOT/dumps}"
WIKI="${WIKI:-enwiki}"
WIKI_DATE="${WIKI_DATE:-latest}"
UA="WikipediaSpeedrunTablebase/1.0 (research; local build)"

if [[ "$WIKI_DATE" == "latest" ]]; then
  BASE="https://dumps.wikimedia.org/${WIKI}/latest"
  PREFIX="${WIKI}-latest"
  MD5_FILE="${WIKI}-latest-md5sums.txt"
else
  BASE="https://dumps.wikimedia.org/${WIKI}/${WIKI_DATE}"
  PREFIX="${WIKI}-${WIKI_DATE}"
  MD5_FILE="${PREFIX}-md5sums.txt"
fi

TABLES=(page redirect linktarget pagelinks)

mkdir -p "$DUMPS"
cd "$DUMPS"

echo "== downloading checksum list ($WIKI_DATE) =="
curl -fsSL --retry 10 --retry-delay 5 -A "$UA" -o "$MD5_FILE" \
  "$BASE/$MD5_FILE"

SNAPSHOT="$(grep -oE "${WIKI}-[0-9]{8}-page\.sql\.gz" "$MD5_FILE" | head -1 | cut -d- -f2)"
if [[ -z "${SNAPSHOT}" ]]; then
  echo "could not determine snapshot date from $MD5_FILE" >&2
  exit 1
fi
if [[ "$WIKI_DATE" != "latest" && "$SNAPSHOT" != "$WIKI_DATE" ]]; then
  echo "requested $WIKI_DATE but checksum list describes $SNAPSHOT" >&2
  exit 1
fi
echo "snapshot date: $SNAPSHOT"

download_verified() {
  local file="$1" url="$2" expected="$3"
  local remote_size local_size actual
  if [[ -f "$file" ]]; then
    actual="$(md5sum "$file" | awk '{print $1}')"
    if [[ "$actual" == "$expected" ]]; then
      echo "ok $file (already verified, $(stat -c%s "$file") bytes)"
      return 0
    fi
    # A corrupt file that already has the full remote size cannot be
    # resumed: curl gets HTTP 416.  Restart only in that case.
    remote_size="$(curl -fsIL --retry 3 --retry-delay 2 -A "$UA" "$url" | tr -d '\r' | awk 'tolower($1) == "content-length:" { n = $2 } END { print n }')"
    local_size="$(stat -c%s "$file")"
    if [[ -z "$remote_size" || "$local_size" -ge "$remote_size" ]]; then
      echo "existing $file is corrupt or complete with a bad checksum; restarting download"
      rm -f "$file"
    else
      echo "existing $file is incomplete; resuming download"
    fi
  fi
  local curl_args=(-fL --retry 10 --retry-delay 5 -A "$UA")
  if [[ -f "$file" ]]; then
    curl "${curl_args[@]}" -C - -o "$file" "$url" || {
      echo "resume failed for $file; restarting from scratch"
      rm -f "$file"
      curl "${curl_args[@]}" -o "$file" "$url"
    }
  else
    curl "${curl_args[@]}" -o "$file" "$url"
  fi
  actual="$(md5sum "$file" | awk '{print $1}')"
  if [[ "$actual" != "$expected" ]]; then
    echo "checksum mismatch for $file after resume; retrying from scratch" >&2
    rm -f "$file"
    curl "${curl_args[@]}" -o "$file" "$url"
    actual="$(md5sum "$file" | awk '{print $1}')"
    if [[ "$actual" != "$expected" ]]; then
      echo "checksum mismatch for $file: expected '$expected', got '$actual'" >&2
      return 1
    fi
  fi
  echo "ok $file ($(stat -c%s "$file") bytes)"
}

for table in "${TABLES[@]}"; do
  file="${PREFIX}-${table}.sql.gz"
  remote_file="${WIKI}-${SNAPSHOT}-${table}.sql.gz"
  expected="$(awk -v f="$remote_file" '$2 == f { print $1; exit }' "$MD5_FILE")"
  if [[ -z "$expected" ]]; then
    echo "checksum list does not contain $remote_file" >&2
    exit 1
  fi
  echo "== $file =="
  download_verified "$file" "$BASE/$file" "$expected"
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
