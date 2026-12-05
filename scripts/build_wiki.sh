#!/usr/bin/env bash
# Build a complete tablebase for a non-English wiki from verified dumps.
#
#   WIKI=plwiki LANG=pl WIKI_NAME="Polish Wikipedia" \
#   WIKI_URL=https://pl.wikipedia.org/wiki/ \
#   scripts/build_wiki.sh
#
# Inputs:
#   DUMPS        dump directory with SNAPSHOT (default: dumps-<lang>)
#   ENDINGS_LIST ending titles (default: endings/vital_<lang>.txt)
#   WORK         output directory (default: <lang>)
#   HF_BASE      dataset base URL for the manifest (default: .../pl)
#
# Output:
#   <work>/graph, <work>/endings, <work>/index, <work>/site_data
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WIKI="${WIKI:-plwiki}"
LANG="${LANG:-pl}"
WIKI_NAME="${WIKI_NAME:-Polish Wikipedia}"
WIKI_URL="${WIKI_URL:-https://${LANG}.wikipedia.org/wiki/}"
WORK="${WORK:-$ROOT/$LANG}"
DUMPS="${DUMPS:-$ROOT/dumps-$LANG}"
ENDINGS_LIST="${ENDINGS_LIST:-$ROOT/endings/vital_${LANG}.txt}"
THREADS="${THREADS:-$(nproc)}"
HF_BASE="${HF_BASE:-https://huggingface.co/datasets/micpilar/wikipedia-speedrun-tablebases/resolve/main/$LANG}"

GRAPH="$WORK/graph"
ENDINGS="$WORK/endings"
INDEX="$WORK/index"
SITE="$WORK/site_data"
VERSION="$(sed -n 's/^snapshot=//p' "$DUMPS/SNAPSHOT" 2>/dev/null || true)"
[[ -n "$VERSION" ]] || { echo "build_wiki: no snapshot in $DUMPS/SNAPSHOT" >&2; exit 1; }
[[ -f "$ENDINGS_LIST" ]] || { echo "build_wiki: missing $ENDINGS_LIST" >&2; exit 1; }

mkdir -p "$WORK" "$WORK/logs" "$INDEX"
cd "$ROOT"
make -j"$THREADS"

if [[ ! -f "$GRAPH/meta.txt" ]]; then
  echo "== graph: $WIKI $VERSION =="
  WIKI="$WIKI" DUMPS="$DUMPS" GRAPH="$GRAPH" THREADS="$THREADS" \
    LOG="$WORK/logs/build-$VERSION.log" "$ROOT/scripts/build_graph.sh"
else
  echo "== graph already built: $GRAPH =="
fi

echo "== endings: $(wc -l < "$ENDINGS_LIST") titles =="
GRAPH="$GRAPH" OUT="$ENDINGS" INDEX="$INDEX/endings.tsv" DUMPS="$DUMPS" \
  THREADS="$THREADS" LOG="$WORK/logs/generate-$VERSION.log" \
  "$ROOT/scripts/generate.sh" "$ENDINGS_LIST"

echo "== browser shards: endings =="
python3 scripts/make_site_data.py \
  --graph "$GRAPH" --endings "$ENDINGS" --index "$INDEX" \
  --out "$SITE" --workers "${WORKERS:-8}" --only endings \
  --dataset-base "$HF_BASE" \
  --data-path "site-$VERSION" --endings-path "endings-$VERSION" \
  --diffs-path "diffs-$VERSION" \
  --wiki "$LANG" --language "$LANG" --wiki-name "$WIKI_NAME" --wiki-url "$WIKI_URL"

CONCEPTS=""
if [[ -f "$ROOT/site_data/endings.json.gz" && -f "$ROOT/endings/vital_${LANG}_map.tsv" ]]; then
  echo "== cross-wiki concepts =="
  python3 scripts/make_concepts.py \
    --en "$ROOT/site_data/endings.json.gz" \
    --other "$SITE/endings.json.gz" \
    --map "$ROOT/endings/vital_${LANG}_map.tsv" \
    --out "$SITE/concepts.json.gz"
  CONCEPTS="concepts.json.gz"
fi

echo "== browser shards: titles, page ids, forward links =="
python3 scripts/make_site_data.py \
  --graph "$GRAPH" --endings "$ENDINGS" --index "$INDEX" \
  --out "$SITE" --workers "${WORKERS:-8}" \
  --only titles,pageids,forward,unreachable \
  --dataset-base "$HF_BASE" \
  --data-path "site-$VERSION" --endings-path "endings-$VERSION" \
  --diffs-path "diffs-$VERSION" \
  --wiki "$LANG" --language "$LANG" --wiki-name "$WIKI_NAME" --wiki-url "$WIKI_URL" \
  ${CONCEPTS:+--concepts "$CONCEPTS"}

echo
echo "build complete: $WIKI $VERSION"
echo "  graph:   $GRAPH"
echo "  endings: $ENDINGS"
echo "  site:    $SITE"
echo
echo "Next: scripts/publish_wiki.sh"
