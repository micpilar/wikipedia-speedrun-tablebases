#!/usr/bin/env bash
# End-to-end build.  Long-running: download, graph, Level 3, then Level 4.
#
#   scripts/run_all.sh            # everything
#   LEVEL3_ONLY=1 scripts/run_all.sh
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

scripts/download.sh
scripts/build_graph.sh
python3 scripts/fetch_endings.py --level 3 --out endings/vital3.txt
python3 scripts/fetch_endings.py --level 4 --out endings/vital4.txt
scripts/generate.sh endings/vital3.txt
if [[ "${LEVEL3_ONLY:-0}" != "1" ]]; then
  scripts/generate.sh endings/vital4.txt
fi
