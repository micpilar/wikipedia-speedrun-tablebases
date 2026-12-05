#!/usr/bin/env bash
# Rebuild the tablebase for a downloaded dump, archive the previous snapshot,
# and generate the cross-snapshot diffs plus browser data.
#
#   scripts/rebuild_snapshot.sh NEW_DATE OLD_DATE
#   scripts/rebuild_snapshot.sh 20261201 2026-11-01
#
# Prerequisites:
#   * dumps/SNAPSHOT names NEW_DATE and the four dated SQL dumps MD5-verified;
#   * the previous graph/, endings/ and index/ are the OLD_DATE snapshot;
#   * enough free disk for one extra graph + ending set (~18 GB).
#
# The build happens in graph-NEW and endings-NEW first.  Nothing is moved into
# place until both are complete and every old ending has a new table.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NEW="${1:?usage: scripts/rebuild_snapshot.sh NEW_DATE OLD_DATE}"
OLD="${2:?usage: scripts/rebuild_snapshot.sh NEW_DATE OLD_DATE}"
DUMPS="$ROOT/dumps"
GRAPH_NEW="$ROOT/graph-$NEW"
ENDINGS_NEW="$ROOT/endings-$NEW"
INDEX_NEW="$ROOT/index-$NEW"
DIFFS_NEW="$ROOT/diffs-$NEW"
ARCHIVE="$ROOT/archive/$OLD"

die() { echo "rebuild: $*" >&2; exit 1; }

snapshot="$(sed -n 's/^snapshot=//p' "$DUMPS/SNAPSHOT" 2>/dev/null || true)"
[[ "$snapshot" == "$NEW" ]] || die "dumps/SNAPSHOT is '$snapshot', expected $NEW"
for table in page redirect linktarget pagelinks; do
  [[ -f "$DUMPS/enwiki-$NEW-$table.sql.gz" ]] ||
    die "missing dumps/enwiki-$NEW-$table.sql.gz"
done
[[ -f "$ROOT/endings/vital3.txt" && -f "$ROOT/endings/vital4.txt" ]] ||
  die "endings/vital3.txt and vital4.txt are required"
[[ -f "$ROOT/graph/meta.txt" ]] || die "no current graph; cannot derive the old snapshot"
[[ ! -e "$ARCHIVE" ]] || die "archive/$OLD already exists; refusing to overwrite it"

old_tables="$(find "$ROOT/endings" -name '*.wtd' | wc -l)"
[[ "$old_tables" -gt 0 ]] || die "current endings/ has no .wtd tables"
echo "rebuild: $OLD -> $NEW, $old_tables old tables"

# 1. New graph, resumable.
if [[ ! -f "$GRAPH_NEW/meta.txt" ]]; then
  GRAPH="$GRAPH_NEW" LOG="$ROOT/logs/build-$NEW.log" "$ROOT/scripts/build_graph.sh"
fi

# 2. New ending tables, resumable.  generate.sh skips existing .wtd files.
mkdir -p "$ENDINGS_NEW" "$INDEX_NEW"
for list in vital3 vital4; do
  GRAPH="$GRAPH_NEW" OUT="$ENDINGS_NEW" INDEX="$INDEX_NEW/endings.tsv" \
    LOG="$ROOT/logs/generate-$list-$NEW.log" \
    "$ROOT/scripts/generate.sh" "$ROOT/endings/$list.txt"
done

new_tables="$(find "$ENDINGS_NEW" -name '*.wtd' | wc -l)"
[[ "$new_tables" -eq "$old_tables" ]] ||
  die "new set has $new_tables tables, old set has $old_tables"

# 3. Move the old snapshot aside, then promote the new one.
mkdir -p "$ARCHIVE"
for dir in graph endings index site_data; do
  if [[ -e "$ROOT/$dir" ]]; then
    mv "$ROOT/$dir" "$ARCHIVE/$dir"
  fi
done
[[ -e "$ROOT/diffs" ]] && mv "$ROOT/diffs" "$ARCHIVE/diffs"
mv "$GRAPH_NEW" "$ROOT/graph"
mv "$ENDINGS_NEW" "$ROOT/endings"
mv "$INDEX_NEW" "$ROOT/index"
cp "$ARCHIVE/endings"/vital*.txt "$ROOT/endings"/ 2>/dev/null || true

# 4. Compact diffs aligned to the new node order.
"$ROOT/wtb" diff --old-graph "$ARCHIVE/graph" --old-endings "$ARCHIVE/endings" \
  --new-graph "$ROOT/graph" --new-endings "$ROOT/endings" \
  --out "$DIFFS_NEW" --threads "${THREADS:-$(nproc)}"
mv "$DIFFS_NEW" "$ROOT/diffs"

# 5. Browser shards, comparison summary, and manifest.
python3 "$ROOT/scripts/make_site_data.py" \
  --graph "$ROOT/graph" --endings "$ROOT/endings" --index "$ROOT/index" \
  --diffs "$ROOT/diffs" --old-manifest "$ARCHIVE/site_data/manifest.json" \
  --out "$ROOT/site_data" --workers "${WORKERS:-8}" \
  --data-path "site-$NEW" --endings-path "endings-$NEW" --diffs-path "diffs-$NEW"

cat <<MSGS

rebuild complete: $OLD -> $NEW
  archive:  $ARCHIVE
  graph:    $ROOT/graph
  endings:  $ROOT/endings ($new_tables tables)
  diffs:    $ROOT/diffs
  site:     $ROOT/site_data

Next: validate, upload endings-$NEW + site-$NEW + diffs-$NEW to HF, update the
site/manifest.json pointer, sync web/ to docs/, upload the Space app, then
commit and push.
MSGS
