#!/usr/bin/env python3
"""Build a compact cross-wiki concept comparison file.

Matches English and Polish endings through the vital-article langlink map and
stores each ending's mean and maximum distance in both tablebases:

    {"cols": ["en", "pl", "en_mean", "pl_mean", "en_max", "pl_max"],
     "rows": [["Aristotle", "Arystoteles", 2.13, 2.07, 5, 5], ...]}

Usage:
  python3 scripts/make_concepts.py \
      --en site_data/endings.json.gz \
      --other pl/site_data/endings.json.gz \
      --map endings/vital_pl_map.tsv \
      --out pl/site_data/concepts.json.gz
"""

from __future__ import annotations

import argparse
import gzip
import json
import os


def load(path: str) -> dict[str, dict]:
    with gzip.open(path, "rb") as f:
        rows = json.load(f)
    return {row["t"]: row for row in rows}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--en", required=True, help="English endings.json.gz")
    ap.add_argument("--other", required=True, help="other wiki endings.json.gz")
    ap.add_argument("--map", required=True, help="English<TAB>other title map")
    ap.add_argument("--out", required=True)
    args = ap.parse_args(argv)

    en = load(args.en)
    other = load(args.other)
    rows = []
    missing = 0
    with open(args.map, encoding="utf-8") as f:
        for line in f:
            line = line.rstrip("\n")
            if not line or "\t" not in line:
                continue
            en_title, other_title = line.split("\t", 1)
            a = en.get(en_title)
            b = other.get(other_title)
            if not a or not b:
                missing += 1
                continue
            rows.append([
                en_title,
                other_title,
                a["m"],
                b["m"],
                a["d"],
                b["d"],
            ])
    rows.sort(key=lambda r: r[0])
    delta = sum(r[3] - r[2] for r in rows) / len(rows) if rows else 0.0
    payload = {
        "cols": ["en", "pl", "en_mean", "pl_mean", "en_max", "pl_max"],
        "delta_mean": round(delta, 5),
        "rows": rows,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "wb") as f:
        f.write(gzip.compress(
            json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode(),
            mtime=0,
        ))
    print(f"concepts: {len(rows):,} matched, {missing:,} missing, "
          f"mean delta {delta:+.4f} clicks")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
