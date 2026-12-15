#!/usr/bin/env python3
"""Build the small shared-title pool used by the browser's random pairs.

The **Article -> article** random run must start and end on titles that exist
in both the English and Polish snapshots.  Looking those up shard by shard in
the browser is slow on a cold cache (and can miss on chunks dominated by local
place names), so this script samples the intersection once and writes a compact
gzipped list next to the web app.

Each entry is ``[title, mask]``.  The mask says where the title has a
precomputed ending table:

* ``0`` - article only (a valid start or an on-demand ending),
* ``1`` - English ending,
* ``2`` - Polish ending,
* ``3`` - both.

The list always includes every title that is a precomputed ending in at least
one wiki and exists in both title indexes, plus a random sample of other shared
titles for varied starts.  Re-run the script whenever either snapshot changes.

    python3 scripts/make_shared_pool.py
    python3 scripts/make_shared_pool.py --sample 4096 --seed 7
"""

from __future__ import annotations

import argparse
import gzip
import json
import random
from pathlib import Path


def read_titles(site: Path) -> set[str]:
    titles: set[str] = set()
    for path in sorted((site / "titles").glob("*.gz")):
        with gzip.open(path, "rt", encoding="utf-8") as f:
            for line in f:
                titles.add(line.rstrip("\n").split("\t", 1)[1])
    return titles


def read_endings(site: Path) -> tuple[set[str], str]:
    with gzip.open(site / "endings.json.gz", "rt", encoding="utf-8") as f:
        rows = json.load(f)
    snapshot = ""
    manifest = site / "manifest.json"
    if manifest.exists():
        with manifest.open(encoding="utf-8") as f:
            snapshot = json.load(f).get("snapshot", "")
    return {row["t"] for row in rows}, snapshot


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--en-site", default=str(root / "site_data"))
    ap.add_argument("--pl-site", default=str(root / "pl" / "site_data"))
    ap.add_argument("--out", default=str(root / "web" / "shared-titles.json"))
    ap.add_argument("--sample", type=int, default=2048,
                    help="extra shared non-ending titles for varied starts")
    ap.add_argument("--seed", type=int, default=20261201)
    args = ap.parse_args()

    en_site, pl_site = Path(args.en_site), Path(args.pl_site)
    print("reading title indexes…")
    en_titles = read_titles(en_site)
    pl_titles = read_titles(pl_site)
    shared = en_titles & pl_titles
    en_endings, en_snapshot = read_endings(en_site)
    pl_endings, pl_snapshot = read_endings(pl_site)

    ending_rows: dict[str, int] = {}
    for title in en_endings | pl_endings:
        if title not in shared:
            continue
        mask = (1 if title in en_endings else 0) | (2 if title in pl_endings else 0)
        ending_rows[title] = mask

    non_endings = sorted(shared - set(ending_rows))
    extra = random.Random(args.seed).sample(non_endings, min(args.sample, len(non_endings)))
    entries = [[title, ending_rows.get(title, 0)] for title in sorted(ending_rows)]
    entries.extend([title, 0] for title in sorted(extra))

    payload = {
        "version": 1,
        "snapshot_en": en_snapshot,
        "snapshot_pl": pl_snapshot,
        "titles": entries,
    }
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")
    both = sum(1 for _, mask in entries if mask == 3)
    print(
        f"{len(entries):,} titles -> {out} ({out.stat().st_size:,} bytes); "
        f"{len(ending_rows):,} shared endings ({both:,} in both), "
        f"{len(extra):,} extra starts"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
