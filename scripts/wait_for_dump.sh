#!/usr/bin/env bash
# Wait for a monthly Wikipedia dump to finish, then download the SQL tables.
#
#   scripts/wait_for_dump.sh 20261201
#
# The dump directory appears on the 1st, but the files are written over the
# following hours.  md5sums.txt is published once the files are complete, so
# use it as the ready signal and keep the whole download restartable.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATE="${1:?usage: scripts/wait_for_dump.sh YYYYMMDD}"
BASE="https://dumps.wikimedia.org/enwiki/${DATE}"
UA="WikipediaSpeedrunTablebase/1.0 (research; local build)"
MD5="$ROOT/dumps/enwiki-${DATE}-md5sums.txt"
LOG="$ROOT/logs/wait-${DATE}.log"
mkdir -p "$ROOT/dumps" "$ROOT/logs"

log() { echo "[$(date -u +%H:%M:%S)] $*" | tee -a "$LOG"; }

log "waiting for $BASE to finish"
for attempt in $(seq 1 576); do
  tmp="$MD5.tmp"
  if curl -fsSL --max-time 120 -A "$UA" -o "$tmp" "$BASE/enwiki-${DATE}-md5sums.txt" 2>/dev/null; then
    missing=0
    for table in page redirect linktarget pagelinks; do
      if ! grep -q "enwiki-${DATE}-${table}.sql.gz" "$tmp"; then
        missing=1
      fi
    done
    if [[ "$missing" == "0" ]]; then
      mv "$tmp" "$MD5"
      log "all four tables are listed in md5sums.txt"
      break
    fi
    rm -f "$tmp"
  fi
  if [[ "$attempt" == "576" ]]; then
    log "timed out waiting for the dump"
    exit 1
  fi
  if (( attempt % 12 == 0 )); then
    log "still waiting (${attempt}/576 checks)"
  fi
  sleep 300
done

for attempt in 1 2 3 4 5; do
  log "downloading and verifying (attempt $attempt)"
  if WIKI_DATE="$DATE" "$ROOT/scripts/download.sh"; then
    log "download complete"
    exit 0
  fi
  log "download attempt failed; retrying in 5 minutes"
  sleep 300
done
log "download failed after five attempts"
exit 1
