#!/usr/bin/env bash
# Publish the current snapshot to Hugging Face, idempotently.
#
# Plain run (safe on a metered connection):
#   uploads the app, index, cards and the stable manifest; skips the big data
#   directories, which are normally already live.
#
# Full run (only if a data directory is missing or was rebuilt):
#   scripts/publish_release.sh --all
#   uploads endings-<date>, site-<date>, diffs-<date> and graph/ first.
#
# The manifest is always published last, so the previous release stays live
# until all data and the app are in place.  Re-running is harmless: hf upload
# compares hashes and transfers only changed files.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

REPO="${WTB_REPO:-micpilar/wikipedia-speedrun-tablebases}"
SPACE="${WTB_SPACE:-micpilar/wikipedia-speedrun-probe}"
ALL=0
VERIFY=0

usage() {
  cat <<'EOF'
Usage: scripts/publish_release.sh [--all] [--verify]

  (default)  publish app, index, cards and manifest; skip big data dirs
  --all      also upload endings-<date>, site-<date>, diffs-<date>, graph/
  --verify   compare remote file counts for the big data dirs

The manifest is uploaded last. Re-running only transfers changed files.
EOF
}

for arg in "$@"; do
  case "$arg" in
    --all) ALL=1 ;;
    --verify) VERIFY=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

VERSION="$(sed -n 's/^snapshot=//p' dumps/SNAPSHOT | head -1)"
if [[ -z "$VERSION" ]]; then
  echo "error: dumps/SNAPSHOT has no snapshot= line" >&2
  exit 1
fi
SITE="site-$VERSION"
ENDINGS="endings-$VERSION"
DIFFS="diffs-$VERSION"

echo "release: $VERSION"
echo "dataset: $REPO"
echo "space:   $SPACE"
echo

upload() { # upload <local> <remote> <repo-type> [extra args...]
  local local_path="$1" remote_path="$2" repo_type="$3"
  shift 3
  echo ">> $local_path -> $repo_type:$remote_path"
  hf upload "$REPO" "$local_path" "$remote_path" --repo-type "$repo_type" "$@" \
    | sed 's/^/   /'
}

upload_space() { # upload_space <local> <remote> [extra args...]
  local local_path="$1" remote_path="$2"
  shift 2
  echo ">> $local_path -> space:$remote_path"
  hf upload "$SPACE" "$local_path" "$remote_path" --repo-type space "$@" \
    | sed 's/^/   /'
}

if [[ "$ALL" == 1 ]]; then
  echo "== data directories =="
  upload endings "$ENDINGS" dataset \
    --commit-message "Add $VERSION ending tables"
  upload site_data "$SITE" dataset \
    --commit-message "Add $VERSION browser data"
  upload diffs "$DIFFS" dataset \
    --commit-message "Add $VERSION snapshot diff"
  upload graph graph dataset \
    --commit-message "Rebuild graph for $VERSION"
  echo
else
  echo "== data directories skipped (already published; use --all to upload) =="
  echo
fi

echo "== index and snapshot marker =="
upload index index dataset \
  --commit-message "Update index for $VERSION"
upload dumps/SNAPSHOT dumps/SNAPSHOT dataset \
  --commit-message "Record $VERSION dump checksums"
echo

echo "== dataset card =="
upload cards/dataset-README.md README.md dataset \
  --commit-message "Update dataset card for $VERSION"
echo

echo "== static Space app =="
upload_space web . \
  --commit-message "Deploy $VERSION app"
upload_space cards/space-README.md README.md \
  --commit-message "Update Space card for $VERSION"
echo

echo "== stable manifest (last) =="
upload site_data/manifest.json site/manifest.json dataset \
  --commit-message "Publish $VERSION manifest"
echo

echo "== verify live manifest =="
python3 - "$REPO" "$VERSION" <<'PY'
import json, sys, time, urllib.request

repo, version = sys.argv[1], sys.argv[2]
url = (
    f"https://huggingface.co/datasets/{repo}/resolve/main/site/manifest.json"
    f"?t={int(time.time())}"
)
with urllib.request.urlopen(url, timeout=60) as r:
    manifest = json.load(r)
print("snapshot:    ", manifest.get("snapshot"))
print("articles:    ", manifest.get("articles"))
print("data_base:   ", manifest.get("data_base"))
print("endings_base:", manifest.get("endings_base"))
print("diffs_base:  ", manifest.get("diffs_base"))
if manifest.get("snapshot") != f"{version[:4]}-{version[4:6]}-{version[6:]}":
    raise SystemExit(f"error: live manifest is not {version}")
print("manifest OK")
PY

if [[ "$VERIFY" == 1 ]]; then
  echo
  echo "== local vs remote file counts =="
  python3 - "$REPO" "$SITE" "$ENDINGS" "$DIFFS" <<'PY'
import os, sys
from huggingface_hub import HfApi

repo, site, endings, diffs = sys.argv[1:5]
remote_files = HfApi().list_repo_files(repo, repo_type="dataset")
pairs = [
    ("site_data", site + "/"),
    ("endings", endings + "/"),
    ("diffs", diffs + "/"),
    ("graph", "graph/"),
]
bad = False
for local_dir, prefix in pairs:
    local = sum(len(files) for _, _, files in os.walk(local_dir))
    remote = sum(1 for f in remote_files if f.startswith(prefix))
    mark = "OK" if local == remote else "MISMATCH"
    bad = bad or local != remote
    print(f"{local_dir:<12} local {local:>7}  remote {remote:>7}  {mark}")
raise SystemExit(1 if bad else 0)
PY
fi

echo
echo "DONE: $VERSION published."
