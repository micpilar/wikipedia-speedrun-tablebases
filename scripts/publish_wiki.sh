#!/usr/bin/env bash
# Publish the Polish tablebase to Hugging Face, idempotently.
#
#   scripts/publish_wiki.sh              # endings + site data + manifest
#   scripts/publish_wiki.sh --all        # also upload pl/graph (~0.9 GB)
#   scripts/publish_wiki.sh --manifest-only
#   scripts/publish_wiki.sh --verify     # compare local/remote file counts
#   scripts/publish_wiki.sh --no-app     # skip the shared app and cards
#
# The manifest is uploaded before the app, so the app never points at missing files.
# Re-running is harmless: hf upload compares hashes and sends only changes.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

REPO="${WTB_REPO:-micpilar/wikipedia-speedrun-tablebases}"
SPACE="${WTB_SPACE:-micpilar/wikipedia-speedrun-probe}"
# Do not use LANG: it is a standard locale variable in most shells.
WIKI="${WTB_WIKI:-pl}"
WORK="${WORK:-$ROOT/$WIKI}"
DUMPS="${DUMPS:-$ROOT/dumps-$WIKI}"
ALL=0
VERIFY=0
MANIFEST_ONLY=0
DRY=0
WITH_APP=1

usage() {
  cat <<'EOF'
Usage: scripts/publish_wiki.sh [--all] [--manifest-only] [--verify] [--dry-run] [--no-app]

  (default)        upload pl/endings-<date>, pl/site-<date>, pl/manifest.json,
                   then the shared app and cards
  --all            also upload pl/graph
  --manifest-only  only refresh pl/manifest.json
  --verify         compare local and remote file counts
  --dry-run        print the plan and sizes, then exit
  --no-app         skip the shared app and cards

The manifest is uploaded before the app. Re-running only transfers changed files.
EOF
}

for arg in "$@"; do
  case "$arg" in
    --all) ALL=1 ;;
    --manifest-only) MANIFEST_ONLY=1 ;;
    --verify) VERIFY=1 ;;
    --dry-run) DRY=1 ;;
    --no-app) WITH_APP=0 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

[[ "$MANIFEST_ONLY" == 1 ]] && WITH_APP=0

VERSION="$(sed -n 's/^snapshot=//p' "$DUMPS/SNAPSHOT" | head -1)"
if [[ -z "$VERSION" ]]; then
  echo "error: $DUMPS/SNAPSHOT has no snapshot= line" >&2
  exit 1
fi
SITE="$WIKI/site-$VERSION"
ENDINGS="$WIKI/endings-$VERSION"
GRAPH="$WIKI/graph"
MANIFEST="$WORK/site_data/manifest.json"
[[ -f "$MANIFEST" ]] || { echo "error: missing $MANIFEST" >&2; exit 1; }

MANIFEST_ENDINGS="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["endings"])' "$MANIFEST")"
WTD_COUNT="$(find "$WORK/endings" -type f -name '*.wtd' | wc -l)"
if [[ "$WTD_COUNT" -ne "$MANIFEST_ENDINGS" ]]; then
  echo "error: $WORK/endings has $WTD_COUNT .wtd files but the manifest says $MANIFEST_ENDINGS" >&2
  exit 1
fi

echo "wiki:    $WIKI"
echo "release: $VERSION"
echo "dataset: $REPO"
echo "endings: $WTD_COUNT tables, $(du -sh "$WORK/endings" | cut -f1)"
echo "site:    $(find "$WORK/site_data" -type f | wc -l) files, $(du -sh "$WORK/site_data" | cut -f1)"
echo "app:     $(find web -type f | wc -l) files, $(du -sh web | cut -f1)"
if [[ "$ALL" == 1 ]]; then
  echo "graph:   $(du -sh "$WORK/graph" | cut -f1)"
fi
echo
if [[ "$DRY" == 1 ]]; then
  echo "dry run: nothing uploaded."
  exit 0
fi

upload() { # upload <local> <remote> [extra args...]
  local local_path="$1" remote_path="$2"
  shift 2
  echo ">> $local_path -> dataset:$remote_path"
  hf upload "$REPO" "$local_path" "$remote_path" --repo-type dataset "$@" \
    | sed 's/^/   /'
}

if [[ "$MANIFEST_ONLY" == 0 ]]; then
  echo "== data directories =="
  upload "$WORK/endings" "$ENDINGS" \
    --commit-message "Add $WIKI $VERSION ending tables"
  upload "$WORK/site_data" "$SITE" \
    --commit-message "Add $WIKI $VERSION browser data"
  if [[ "$ALL" == 1 ]]; then
    upload "$WORK/graph" "$GRAPH" \
      --commit-message "Add $WIKI $VERSION graph"
  else
    echo "   (graph skipped; use --all to upload $GRAPH)"
  fi
  echo
fi

echo "== stable manifest (last) =="
upload "$MANIFEST" "$WIKI/manifest.json" \
  --commit-message "Publish $WIKI $VERSION manifest"
echo

if [[ "$WITH_APP" == 1 ]]; then
  echo "== shared app and cards =="
  echo ">> web -> space:."
  hf upload "$SPACE" web . --repo-type space \
    --commit-message "Deploy multi-wiki app for $WIKI $VERSION" \
    | sed 's/^/   /'
  echo ">> cards/dataset-README.md -> dataset:README.md"
  hf upload "$REPO" cards/dataset-README.md README.md --repo-type dataset \
    --commit-message "Update dataset card for $WIKI $VERSION" \
    | sed 's/^/   /'
  echo ">> cards/space-README.md -> space:README.md"
  hf upload "$SPACE" cards/space-README.md README.md --repo-type space \
    --commit-message "Update Space card for $WIKI $VERSION" \
    | sed 's/^/   /'
  echo
fi

echo "== verify live manifest =="
python3 - "$REPO" "$WIKI" "$VERSION" <<'PY'
import json, sys, time, urllib.request

repo, lang, version = sys.argv[1], sys.argv[2], sys.argv[3]
url = (
    f"https://huggingface.co/datasets/{repo}/resolve/main/{lang}/manifest.json"
    f"?t={int(time.time())}"
)
with urllib.request.urlopen(url, timeout=60) as r:
    manifest = json.load(r)
print("snapshot:    ", manifest.get("snapshot"))
print("wiki:        ", manifest.get("wiki_name"))
print("articles:    ", manifest.get("articles"))
print("endings:     ", manifest.get("endings"))
print("data_base:   ", manifest.get("data_base"))
print("endings_base:", manifest.get("endings_base"))
want = f"{version[:4]}-{version[4:6]}-{version[6:]}"
if manifest.get("snapshot") != want:
    raise SystemExit(f"error: live manifest is not {want}")
print("manifest OK")
PY

if [[ "$VERIFY" == 1 && "$MANIFEST_ONLY" == 0 ]]; then
  echo
  echo "== local vs remote file counts =="
  python3 - "$REPO" "$WIKI" "$WORK/endings" "$WORK/site_data" "$SITE" "$ENDINGS" "$ALL" <<'PY'
import os, sys
from huggingface_hub import HfApi

repo, lang, local_endings, local_site, site, endings, all_flag = sys.argv[1:8]
remote_files = set(HfApi().list_repo_files(repo, repo_type="dataset"))
# The local folders are pl/endings and pl/site_data, but they are uploaded
# under versioned names (pl/endings-<date>, pl/site-<date>).
pairs = [
    (local_endings, f"{endings}/"),
    (local_site, f"{site}/"),
]
if all_flag == "1":
    pairs.append((f"{lang}/graph", f"{lang}/graph/"))
bad = False
for local_dir, prefix in pairs:
    local = sum(len(files) for _, _, files in os.walk(local_dir))
    remote = sum(1 for f in remote_files if f.startswith(prefix))
    mark = "OK" if local == remote else "MISMATCH"
    bad = bad or local != remote
    print(f"{local_dir:<18} local {local:>7}  remote {remote:>7}  {mark}")
raise SystemExit(1 if bad else 0)
PY
fi

echo
echo "DONE: $WIKI $VERSION published."
