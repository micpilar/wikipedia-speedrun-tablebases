#!/usr/bin/env bash
# Download and MD5-verify a MediaWiki langlinks dump.
#
# The Polish dump is enough to map every Polish article to its English
# counterpart (plwiki -> enwiki langlinks), which is what the semantic
# article -> article random pairs need.  It is about 270 MB compressed for the
# 2026-12-01 snapshot.
#
#   scripts/download_langlinks.sh                    # plwiki 2026-12-01 -> dumps-pl
#   WIKI_DATE=20261201 scripts/download_langlinks.sh
#   WIKI=enwiki scripts/download_langlinks.sh        # ~560 MB -> dumps
#   scripts/download_langlinks.sh /path/to/dumps-pl  # explicit output directory
#
# Safe to re-run: curl resumes a partial file, and an already verified dump is
# skipped.  Nothing is downloaded automatically by the app or the build.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WIKI="${WIKI:-plwiki}"
WIKI_DATE="${WIKI_DATE:-20261201}"
UA="WikipediaSpeedrunTablebase/1.0 (research; local build)"

case "$WIKI" in
  plwiki) DEFAULT_DUMPS="$ROOT/dumps-pl" ;;
  enwiki) DEFAULT_DUMPS="$ROOT/dumps" ;;
  *)      DEFAULT_DUMPS="$ROOT/dumps-${WIKI%wiki}" ;;
esac
DUMPS="${1:-$DEFAULT_DUMPS}"

if [[ "$WIKI_DATE" == "latest" ]]; then
  BASE="https://dumps.wikimedia.org/${WIKI}/latest"
  PREFIX="${WIKI}-latest"
  MD5_FILE="${WIKI}-latest-md5sums.txt"
else
  BASE="https://dumps.wikimedia.org/${WIKI}/${WIKI_DATE}"
  PREFIX="${WIKI}-${WIKI_DATE}"
  MD5_FILE="${PREFIX}-md5sums.txt"
fi

mkdir -p "$DUMPS"
cd "$DUMPS"

echo "$WIKI langlinks dump ($WIKI_DATE) -> $DUMPS"
echo "expected download: about 270 MB for plwiki, 560 MB for enwiki"
echo

if [[ ! -f "$MD5_FILE" ]]; then
  echo "== downloading checksum list =="
  curl -fsSL --retry 10 --retry-delay 5 -A "$UA" -o "$MD5_FILE" \
    "$BASE/$MD5_FILE"
fi

SNAPSHOT="$(grep -oE "${WIKI}-[0-9]{8}-page\.sql\.gz" "$MD5_FILE" | head -1 | cut -d- -f2)"
if [[ -z "$SNAPSHOT" ]]; then
  echo "could not determine snapshot date from $MD5_FILE" >&2
  exit 1
fi
if [[ "$WIKI_DATE" != "latest" && "$SNAPSHOT" != "$WIKI_DATE" ]]; then
  echo "requested $WIKI_DATE but checksum list describes $SNAPSHOT" >&2
  exit 1
fi

REMOTE_FILE="${PREFIX}-langlinks.sql.gz"
FILE="${WIKI}-${SNAPSHOT}-langlinks.sql.gz"
EXPECTED="$(awk -v f="$FILE" '$2 == f { print $1; exit }' "$MD5_FILE")"
if [[ -z "$EXPECTED" ]]; then
  echo "checksum list does not contain $FILE" >&2
  exit 1
fi

URL="$BASE/$REMOTE_FILE"
if [[ -f "$FILE" ]]; then
  ACTUAL="$(md5sum "$FILE" | awk '{print $1}')"
  if [[ "$ACTUAL" == "$EXPECTED" ]]; then
    echo "already downloaded and verified: $DUMPS/$FILE"
    echo "size: $(du -h "$FILE" | cut -f1)"
    exit 0
  fi
  REMOTE_SIZE="$(curl -fsIL --retry 3 --retry-delay 2 -A "$UA" "$URL" | tr -d '\r' | awk 'tolower($1) == "content-length:" { n = $2 } END { print n }')"
  LOCAL_SIZE="$(stat -c%s "$FILE")"
  if [[ -z "$REMOTE_SIZE" || "$LOCAL_SIZE" -ge "$REMOTE_SIZE" ]]; then
    echo "existing $FILE is corrupt or complete with a bad checksum; restarting download"
    rm -f "$FILE"
  else
    echo "existing $FILE is incomplete; resuming download"
  fi
fi

echo "== $REMOTE_FILE -> $FILE =="
CURL_ARGS=(-fL --retry 10 --retry-delay 5 -A "$UA")
if [[ -f "$FILE" ]]; then
  curl "${CURL_ARGS[@]}" -C - -o "$FILE" "$URL" || {
    echo "resume failed for $FILE; restarting from scratch"
    rm -f "$FILE"
    curl "${CURL_ARGS[@]}" -o "$FILE" "$URL"
  }
else
  curl "${CURL_ARGS[@]}" -o "$FILE" "$URL"
fi

ACTUAL="$(md5sum "$FILE" | awk '{print $1}')"
if [[ "$ACTUAL" != "$EXPECTED" ]]; then
  echo "checksum mismatch for $FILE after resume; retrying from scratch" >&2
  rm -f "$FILE"
  curl "${CURL_ARGS[@]}" -o "$FILE" "$URL"
  ACTUAL="$(md5sum "$FILE" | awk '{print $1}')"
  if [[ "$ACTUAL" != "$EXPECTED" ]]; then
    echo "checksum mismatch for $FILE: expected '$EXPECTED', got '$ACTUAL'" >&2
    exit 1
  fi
fi

echo
echo "DONE: $DUMPS/$FILE"
echo "size: $(du -h "$FILE" | cut -f1)"
echo "md5:  $ACTUAL"
echo
echo "Next: build the EN<->PL pair pool from this file.  Do not upload the"
echo "dump to Hugging Face."
