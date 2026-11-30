#!/usr/bin/env python3
"""Check .wtd file integrity without using the C++ tools.

For every table under endings/ this verifies:

  * magic, version, target index and shard/filename consistency;
  * file size equals header + compressed payload;
  * the payload decompresses to exactly one byte per article;
  * the stored layer counts match the actual distance histogram;
  * distance 0 occurs exactly once, at the ending itself.

It is slower than `wtb index` (it decompresses every table) but catches
truncated or corrupted files that a header-only scan would miss.

    python3 scripts/verify_files.py                # all tables
    python3 scripts/verify_files.py --sample 50    # random sample
    python3 scripts/verify_files.py --graph graph  # also check n against graph
"""

import argparse
import glob
import os
import random
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tablebase import UNREACHABLE, WTD, WTD_MAGIC, zstd_decompress


def graph_size(graph_dir):
    if not graph_dir:
        return None
    with open(os.path.join(graph_dir, "titles.bin"), "rb") as f:
        magic, n = struct.unpack("<4sI", f.read(8))
    if magic != b"WTT1":
        raise ValueError("bad titles magic")
    return n


def check_one(path, n_expected=None):
    idx = int(os.path.splitext(os.path.basename(path))[0])
    shard = os.path.basename(os.path.dirname(path))
    if shard != f"{idx & 0xFF:02x}":
        return f"wrong shard {shard} for index {idx}"

    with open(path, "rb") as f:
        raw = f.read(WTD.size)
        if len(raw) != WTD.size:
            return "truncated header"
        fields = WTD.unpack(raw)
        (
            magic,
            version,
            n,
            target,
            page_id,
            max_distance,
            flags,
            reserved,
            uncompressed_size,
            compressed_size,
            *rest,
        ) = fields
        counts = list(rest[:256])
        payload = f.read()
        extra = f.read(1)

    if magic != WTD_MAGIC:
        return "bad magic"
    if version != 1:
        return f"bad version {version}"
    if target != idx:
        return f"header target {target} != filename {idx}"
    if n_expected is not None and n != n_expected:
        return f"article_count {n} != graph {n_expected}"
    if uncompressed_size != n:
        return f"uncompressed_size {uncompressed_size} != {n}"
    if len(payload) != compressed_size:
        return f"payload {len(payload)} != compressed_size {compressed_size}"
    if extra:
        return "trailing bytes after payload"
    if sum(counts) != n:
        return f"counts sum {sum(counts)} != {n}"
    if counts[0] != 1:
        return f"counts[0]={counts[0]}, expected 1"
    if any(counts[d] for d in range(max_distance + 1, UNREACHABLE)):
        return "nonzero count above max_distance"

    dist = zstd_decompress(payload, uncompressed_size) if flags & 1 else payload
    if len(dist) != n:
        return f"decompressed {len(dist)} bytes, expected {n}"
    hist = [0] * 256
    for d in dist:
        hist[d] += 1
    if hist != counts:
        return "stored counts do not match payload histogram"
    if dist[target] != 0:
        return f"target distance is {dist[target]}, expected 0"
    max_reachable = max((d for d in range(UNREACHABLE) if hist[d]), default=0)
    if max_reachable != max_distance:
        return f"max reachable distance {max_reachable} != max_distance {max_distance}"
    return None


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--endings", default="endings")
    ap.add_argument("--graph", default="graph")
    ap.add_argument("--sample", type=int, default=0, help="0 = all files")
    ap.add_argument("--seed", type=int, default=1)
    args = ap.parse_args(argv)

    files = sorted(glob.glob(os.path.join(args.endings, "*", "*.wtd")))
    if not files:
        print("no .wtd files found", file=sys.stderr)
        return 1
    if args.sample and args.sample < len(files):
        random.seed(args.seed)
        files = random.sample(files, args.sample)

    n_expected = graph_size(args.graph if args.graph else None)
    failures = 0
    for i, path in enumerate(files, 1):
        err = check_one(path, n_expected)
        if err:
            print(f"FAIL {path}: {err}")
            failures += 1
        elif i % 100 == 0 or i == len(files):
            print(f"checked {i}/{len(files)}")
    print(f"checked {len(files)} files, failures={failures}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
