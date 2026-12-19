#!/usr/bin/env bash
# Publish the browser app only: web/ -> docs/ (GitHub Pages), the Hugging Face
# Space mirror, and the two README cards.  No tablebase data is uploaded.
#
#   scripts/publish_app.sh                 # sync, commit, push, upload, verify
#   scripts/publish_app.sh --dry-run       # print the plan, change nothing
#   scripts/publish_app.sh --no-push       # publish locally and to the Space only
#   scripts/publish_app.sh --no-space      # commit/push Pages only
#   scripts/publish_app.sh --verify-only   # check the live copies
#
# Re-running is safe: git commit is skipped when there is nothing staged, and
# `hf upload` only sends changed files.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

REPO="${WTB_REPO:-micpilar/wikipedia-speedrun-tablebases}"
SPACE="${WTB_SPACE:-micpilar/wikipedia-speedrun-probe}"
PAGES="${WTB_PAGES:-https://micpilar.github.io/wikipedia-speedrun-tablebases}"
MIRROR="${WTB_MIRROR:-https://micpilar-wikipedia-speedrun-probe.static.hf.space}"
COMMIT_MESSAGE="${WTB_COMMIT_MESSAGE:-Publish dual-wiki on-demand app and worker}"

DRY=0
PUSH=1
SPACE_UP=1
CARDS=1
VERIFY_ONLY=0
VERIFY=1

usage() {
  cat <<'EOF'
Usage: scripts/publish_app.sh [--dry-run] [--no-push] [--no-space] [--no-cards]
                              [--no-verify] [--verify-only]

  (default)      sync web/ -> docs/, run checks, commit and push, upload the
                 Space mirror and cards, then verify both live copies
  --dry-run      print the plan and sizes, change nothing
  --no-push      sync and upload without a git commit or push
  --no-space     skip the Hugging Face Space upload and Space card
  --no-cards     skip the dataset and Space README cards
  --no-verify    skip the live Pages/Space checks
  --verify-only  skip local sync/upload and only check the live copies

This script never uploads ending tables, site data or graphs.
EOF
}

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY=1 ;;
    --no-push) PUSH=0 ;;
    --no-space) SPACE_UP=0 ;;
    --no-cards) CARDS=0 ;;
    --no-verify) VERIFY=0 ;;
    --verify-only) VERIFY_ONLY=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ "$VERIFY_ONLY" == 1 ]]; then
  DRY=0
  PUSH=0
  SPACE_UP=0
  CARDS=0
  VERIFY=1
fi
if [[ "$PUSH" == 0 && "$SPACE_UP" == 0 && "$VERIFY_ONLY" == 0 ]]; then
  VERIFY=0
fi
CHECK_PAGES="$PUSH"
CHECK_MIRROR="$SPACE_UP"
if [[ "$VERIFY_ONLY" == 1 ]]; then
  CHECK_PAGES=1
  CHECK_MIRROR=1
fi

if [[ "$DRY" == 0 && "$VERIFY_ONLY" == 0 && ( "$SPACE_UP" == 1 || "$CARDS" == 1 ) ]]; then
  if ! command -v hf >/dev/null 2>&1; then
    echo "error: the 'hf' CLI is not installed" >&2
    exit 1
  fi
fi
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "error: not a git repository" >&2
  exit 1
fi
if [[ "$VERIFY_ONLY" == 0 ]] && ! command -v rsync >/dev/null 2>&1; then
  echo "error: rsync is required to sync web/ to docs/" >&2
  exit 1
fi

BRANCH="$(git symbolic-ref --quiet --short HEAD || true)"
if [[ -z "$BRANCH" ]]; then
  BRANCH="$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##' || true)"
fi
BRANCH="${BRANCH:-main}"

echo "repo:    $REPO"
echo "space:   $SPACE"
echo "pages:   $PAGES"
echo "mirror:  $MIRROR"
echo "app:     $(find web -type f | wc -l) files, $(du -sh web | cut -f1)"
echo

if [[ "$DRY" == 1 ]]; then
  echo "== plan =="
  echo "1. rsync web/ -> docs/ (markdown docs and .nojekyll stay in docs/)"
  echo "2. node --check web/*.js; py_compile the scripts; bash -n the shell scripts; YAML check"
  echo "3. git add the app, sources, semantic pair pool, on-demand scripts, workflow, README and cards"
  [[ "$PUSH" == 1 ]] && echo "4. git commit and git push origin $BRANCH"
  [[ "$SPACE_UP" == 1 ]] && echo "5. hf upload web/ -> space:$SPACE ."
  [[ "$CARDS" == 1 ]] && echo "6. hf upload cards/dataset-README.md -> dataset:README.md"
  [[ "$CARDS" == 1 && "$SPACE_UP" == 1 ]] && echo "7. hf upload cards/space-README.md -> space:README.md"
  [[ "$VERIFY" == 1 ]] && echo "8. verify $PAGES and $MIRROR"
  echo
  echo "No distance tables, site shards or graphs are uploaded."
  exit 0
fi

if [[ "$VERIFY_ONLY" == 0 ]]; then
  echo "== checks =="
  node --check web/app.js web/table-worker.js
  python3 -m py_compile \
    scripts/download_graph.py \
    scripts/make_shared_pool.py \
    scripts/make_site_data.py \
    scripts/ondemand_index.py \
    scripts/ondemand_publish.py \
    scripts/ondemand_queue.py \
    scripts/ondemand_worker.py
  bash -n scripts/download.sh scripts/download_langlinks.sh \
    scripts/ondemand_service.sh scripts/publish_app.sh
  python3 - <<'PY'
try:
    import yaml
except ImportError:
    print('workflow YAML check skipped (PyYAML not installed)')
else:
    with open('.github/workflows/ondemand.yml', encoding='utf-8') as f:
        yaml.safe_load(f)
    print('workflow YAML ok')
PY
  echo

  echo "== web -> docs =="
  rsync -a --delete --exclude='*.md' --exclude='.nojekyll' web/ docs/
  for f in app.js index.html style.css table-worker.js; do
    diff -q "web/$f" "docs/$f" >/dev/null
  done
  test -s docs/shared-pairs.json.gz
  echo "docs app files match web/"
  echo

  if [[ "$PUSH" == 1 ]]; then
    echo "== commit =="
    git add \
      .github/workflows/ondemand.yml \
      .gitignore \
      Makefile \
      README.md \
      cards/dataset-README.md \
      cards/space-README.md \
      docs \
      scripts/download.sh \
      scripts/download_graph.py \
      scripts/download_langlinks.sh \
      scripts/make_shared_pool.py \
      scripts/make_site_data.py \
      scripts/ondemand_index.py \
      scripts/ondemand_publish.py \
      scripts/ondemand_queue.py \
      scripts/ondemand_service.sh \
      scripts/ondemand_worker.py \
      scripts/publish_app.sh \
      src \
      web
    if git diff --cached --quiet; then
      echo "nothing to commit"
    else
      git commit -m "$COMMIT_MESSAGE"
    fi
    git push origin "HEAD:refs/heads/$BRANCH"
    echo
  else
    echo "== commit skipped (--no-push) =="
    echo
  fi

  if [[ "$SPACE_UP" == 1 ]]; then
    echo "== space mirror =="
    hf upload "$SPACE" web . --repo-type space \
      --commit-message "$COMMIT_MESSAGE" \
      | sed 's/^/   /'
    echo
  fi

  if [[ "$CARDS" == 1 ]]; then
    echo "== cards =="
    hf upload "$REPO" cards/dataset-README.md README.md --repo-type dataset \
      --commit-message "Update dataset card for the dual-wiki on-demand app" \
      | sed 's/^/   /'
    if [[ "$SPACE_UP" == 1 ]]; then
      hf upload "$SPACE" cards/space-README.md README.md --repo-type space \
        --commit-message "Update Space card for the dual-wiki on-demand app" \
        | sed 's/^/   /'
    fi
    echo
  fi
fi

if [[ "$VERIFY" == 0 ]]; then
  echo "live verification skipped"
  exit 0
fi

echo "== verify live copies =="
python3 - "$PAGES" "$MIRROR" "$CHECK_PAGES" "$CHECK_MIRROR" <<'PY'
import gzip
import hashlib
import json
import sys
import time
import urllib.request
from pathlib import Path

pages, mirror = sys.argv[1].rstrip('/'), sys.argv[2].rstrip('/')
check_pages, check_mirror = sys.argv[3] == '1', sys.argv[4] == '1'


def bust(url: str) -> str:
    sep = '&' if '?' in url else '?'
    return f'{url}{sep}v={time.time_ns()}'


def get(url: str, timeout: int = 30) -> str:
    req = urllib.request.Request(bust(url), headers={'User-Agent': 'wtb-publish-check'})
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return response.read().decode('utf-8', 'replace')


def wait_for(url: str, needle: str, attempts: int = 30, delay: int = 10) -> str:
    last = ''
    for i in range(attempts):
        try:
            text = get(url)
            last = f'{len(text)} bytes'
            if needle in text:
                return text
        except Exception as exc:  # noqa: BLE001 - deployment may still be running
            last = str(exc)
        if i + 1 < attempts:
            print(f'   waiting for {url} ({i + 1}/{attempts}): {last}')
            time.sleep(delay)
    raise SystemExit(f'error: {url} did not contain {needle!r} ({last})')


def wait_for_hash(url: str, expected: str, attempts: int = 30, delay: int = 10) -> str:
    last = ''
    for i in range(attempts):
        try:
            text = get(url)
            last = f'{len(text)} bytes'
            if hashlib.sha256(text.encode()).hexdigest() == expected:
                return text
        except Exception as exc:  # noqa: BLE001 - deployment may still be running
            last = str(exc)
        if i + 1 < attempts:
            print(f'   waiting for {url} to match web/app.js ({i + 1}/{attempts}): {last}')
            time.sleep(delay)
    raise SystemExit(f'error: {url} did not match web/app.js ({last})')


def get_bytes(url: str, timeout: int = 30) -> bytes:
    req = urllib.request.Request(bust(url), headers={'User-Agent': 'wtb-publish-check'})
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return response.read()


def wait_for_pair_pool(url: str, attempts: int = 30, delay: int = 10) -> dict:
    last = ''
    for i in range(attempts):
        try:
            raw = get_bytes(url)
            last = f'{len(raw)} bytes'
            if not raw.startswith(b'\x1f\x8b'):
                raise ValueError('not gzip')
            pool = json.loads(gzip.decompress(raw))
            if len(pool.get('pairs', [])) >= 1000:
                return pool
            last = f"{len(pool.get('pairs', []))} pairs"
        except Exception as exc:  # noqa: BLE001 - deployment may still be running
            last = str(exc)
        if i + 1 < attempts:
            print(f'   waiting for {url} ({i + 1}/{attempts}): {last}')
            time.sleep(delay)
    raise SystemExit(f'error: {url} did not expose a usable pair pool ({last})')


local_hash = hashlib.sha256(Path('web/app.js').read_bytes()).hexdigest()
app_texts = {}
pool_data = {}
if check_pages:
    app_texts['pages app.js'] = wait_for_hash(f'{pages}/app.js', local_hash)
    wait_for(f'{pages}/', 'data-probe-scope')
    pool_data['pages'] = wait_for_pair_pool(f'{pages}/shared-pairs.json.gz')
    print('pages:  app.js and index.html expose the probe scope control')
if check_mirror:
    app_texts['mirror app.js'] = wait_for_hash(f'{mirror}/app.js', local_hash)
    wait_for(f'{mirror}/', 'data-probe-scope')
    pool_data['mirror'] = wait_for_pair_pool(f'{mirror}/shared-pairs.json.gz')
    print('mirror: app.js and index.html expose the probe scope control')
if not app_texts:
    raise SystemExit('error: nothing to verify')

# Both on-demand indexes must stay readable.  These are small JSON files, not
# tables, so the check is cheap.
for label, url in [
    ('English index', f'https://huggingface.co/datasets/micpilar/wikipedia-speedrun-tablebases/resolve/main/ondemand/index.json'),
    ('Polish index', f'https://huggingface.co/datasets/micpilar/wikipedia-speedrun-tablebases/resolve/main/pl/ondemand/index.json'),
]:
    try:
        text = get(url)
        print(f'{label}: {len(text)} bytes')
    except Exception as exc:  # noqa: BLE001
        raise SystemExit(f'error: {label}: {exc}')

# wait_for_hash already proved the byte-identical file; keep the marker check
# below for the request wiring.
print('live app.js matches web/app.js')

# A compact marker that the live app still contains the on-demand request path.
for name, text in app_texts.items():
    for marker in ('ondemandIssueUrl', 'data-request-wiki', 'pickSharedPair', 'article-article-uncomputed'):
        if marker not in text:
            raise SystemExit(f'error: {name} is missing {marker!r}')
print('on-demand request wiring present')

for name, pool in pool_data.items():
    pairs = pool.get('pairs', [])
    if len(pairs) < 1000:
        raise SystemExit(f'error: {name} semantic pair pool is too small')
    print(f'{name} semantic pair pool: {len(pairs)} pairs')
print('live verification OK')
PY
