#!/usr/bin/env python3
"""Generate random articles that are already in the analyzed Wikipedia graph.

The generator samples namespace-0 article nodes from `graph/titles.bin`.  By
default it excludes the 2,181 nodes that have no path to any precomputed
ending, using an existing `.wtd` table (or an explicit unreachable list), so
every returned article has a finite distance to every ending.

Examples:

    python3 scripts/random_article.py
    python3 scripts/random_article.py --count 5 --seed 42
    python3 scripts/random_article.py --json
    python3 scripts/random_article.py --end Moon --min-dist 4
    python3 scripts/random_article.py --unreachable site_data/unreachable.json.gz

The full graph and at least one table are required unless
`--allow-unreachable` is used.  With the prebuilt Hugging Face data:

    hf download micpilar/wikipedia-speedrun-tablebases --repo-type dataset \\
      --include "graph/*" "endings/c5/4615877.*" --local-dir wtb-data
    python3 scripts/random_article.py --graph wtb-data/graph \\
      --endings wtb-data/endings --end Moon
"""

from __future__ import annotations

import argparse
import glob
import gzip
import json
import os
import random
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tablebase import Graph, Tablebase, UNREACHABLE


def load_unreachable_file(path: str) -> set[int]:
    raw = gzip.decompress(open(path, "rb").read()) if path.endswith(".gz") else open(path, "rb").read()
    data = json.loads(raw)
    ids = data.get("ids", []) if isinstance(data, dict) else data
    return set(int(x) for x in ids)


def pick_table(graph: Graph, endings_dir: str, end: str | None):
    if end:
        return Tablebase(graph, endings_dir, end)
    files = sorted(glob.glob(os.path.join(endings_dir, "*", "*.wtd")))
    if not files:
        raise SystemExit(
            f"no .wtd tables under {endings_dir}; pass --allow-unreachable, "
            "--unreachable FILE, or --end TITLE"
        )
    idx = int(os.path.splitext(os.path.basename(files[0]))[0])
    return Tablebase(graph, endings_dir, idx)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--graph", default="graph")
    ap.add_argument("--endings", default="endings")
    ap.add_argument("--count", type=int, default=1, help="number of articles (default 1)")
    ap.add_argument("--seed", type=int, help="random seed for reproducible output")
    ap.add_argument("--end", help="ending table used to check reachability (default: first table)")
    ap.add_argument("--min-dist", type=int, help="only articles at least this many clicks from --end")
    ap.add_argument("--unreachable", metavar="FILE", help="JSON/gzip list of node ids to exclude")
    ap.add_argument("--allow-unreachable", action="store_true", help="sample from all graph nodes")
    ap.add_argument("--json", action="store_true", help="print a JSON array")
    args = ap.parse_args(argv)

    if args.count < 1:
        raise SystemExit("--count must be at least 1")
    if args.min_dist is not None and args.min_dist < 0:
        raise SystemExit("--min-dist must be non-negative")

    graph = Graph(args.graph)
    unreachable: set[int] = set()
    tb = None
    if not args.allow_unreachable:
        if args.unreachable:
            unreachable = load_unreachable_file(args.unreachable)
        else:
            tb = pick_table(graph, args.endings, args.end)
            unreachable = {i for i, d in enumerate(tb.dist) if d == UNREACHABLE}
    if args.min_dist is not None:
        if tb is None:
            tb = pick_table(graph, args.endings, args.end)
        if tb is None:
            raise SystemExit("--min-dist needs an ending table")

    rng = random.Random(args.seed)
    if args.min_dist is not None:
        # Reservoir sample the filtered set in one pass.  This avoids both a
        # huge eligible list and the tiny success probability of rejection
        # sampling when only a few articles are deep enough.
        picked: list[int] = []
        eligible = 0
        for u, d in enumerate(tb.dist):
            if d == UNREACHABLE or d < args.min_dist:
                continue
            eligible += 1
            if len(picked) < args.count:
                picked.append(u)
            else:
                j = rng.randrange(eligible)
                if j < args.count:
                    picked[j] = u
        if len(picked) < args.count:
            raise SystemExit(
                f"only {eligible} articles have distance >= {args.min_dist} "
                f"to {graph.title(tb.target)}; cannot pick {args.count}"
            )
    else:
        picked = []
        seen: set[int] = set()
        while len(picked) < args.count:
            u = rng.randrange(graph.n)
            if u in seen or u in unreachable:
                continue
            seen.add(u)
            picked.append(u)

    rows = []
    for u in picked:
        row = {
            "node": u,
            "title": graph.title(u),
            "page_id": graph.page_id(u),
            "url": "https://en.wikipedia.org/wiki/"
            + graph.title(u).replace(" ", "_").replace("/", "%2F"),
        }
        if tb is not None:
            row["distance"] = int(tb.dist[u])
            row["ending"] = tb.target
        rows.append(row)

    if args.json:
        print(json.dumps(rows, ensure_ascii=False, indent=2))
    else:
        for row in rows:
            extra = ""
            if "distance" in row and tb is not None:
                extra = f" — {row['distance']} clicks to {graph.title(tb.target)}"
            print(f"{row['title']} — node {row['node']} — page {row['page_id']}{extra}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
