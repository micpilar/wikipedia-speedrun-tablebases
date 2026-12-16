#!/usr/bin/env python3
"""Build the compact browser dataset used by the static probe site.

The full graph is far too large to load in a browser, so this script emits
small, independently fetchable shards:

    site_data/
      manifest.json          stats, chunk sizes, data URLs
      endings.json.gz        compact ending index (title, ids, max, layer 1, bytes, mean)
      unreachable.json.gz    sorted node ids with no path to any ending
      compare.json.gz        per-ending distance changes vs the previous dump
      titles/000.gz ...      node id -> title, 256 contiguous chunks
      titles/index.json      first title of every title chunk
      pageids/00.gz ...      page id -> node id, 256 hash buckets
      forward/0000.gz ...    out-links for ~1,773 nodes, delta encoded
      forward/index.json     forward chunk geometry

Everything is gzip-compressed with mtime=0 so repeated builds are
byte-identical.  The output directory is ignored by git; upload it to the
Hugging Face dataset under `site/` (see scripts/publish_data.sh).

    python3 scripts/make_site_data.py --out site_data --workers 8

Use --only titles,pageids,forward,endings,unreachable,compare to rebuild a
subset.
"""

from __future__ import annotations

import argparse
import glob
import gzip
import json
import mmap
import os
import struct
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tablebase import WTD, WTD_MAGIC, zstd_decompress

N_TITLE_CHUNKS = 1024
N_FORWARD_CHUNKS = 8192
N_PAGEID_BUCKETS = 1024

DATASET_BASE = (
    "https://huggingface.co/datasets/micpilar/wikipedia-speedrun-tablebases"
    "/resolve/main"
)


def log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def gz(data: bytes, level: int = 6) -> bytes:
    return gzip.compress(data, compresslevel=level, mtime=0)


def write_atomic(path: str, data: bytes) -> None:
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)


def write_gz(path: str, raw: bytes, level: int = 6) -> None:
    write_atomic(path, gz(raw, level))


def exists(path: str) -> bool:
    return os.path.exists(path) and os.path.getsize(path) > 0


class Titles:
    def __init__(self, path: str):
        self.f = open(path, "rb")
        self.mm = mmap.mmap(self.f.fileno(), 0, access=mmap.ACCESS_READ)
        magic, self.n = struct.unpack_from("<4sI", self.mm, 0)
        if magic != b"WTT1":
            raise ValueError(f"{path}: bad magic")
        self.off = np.frombuffer(self.mm, dtype="<u8", count=self.n + 1, offset=8)
        self.blob = 8 + (self.n + 1) * 8

    def get(self, u: int) -> str:
        a = int(self.off[u])
        b = int(self.off[u + 1])
        return self.mm[self.blob + a : self.blob + b].decode("utf-8", "replace")


class Forward:
    def __init__(self, path: str):
        self.f = open(path, "rb")
        self.mm = mmap.mmap(self.f.fileno(), 0, access=mmap.ACCESS_READ)
        magic, self.n, self.m = struct.unpack_from("<4sIQ", self.mm, 0)
        if magic != b"WTF1":
            raise ValueError(f"{path}: bad magic")
        self.off = np.frombuffer(self.mm, dtype="<u4", count=self.n + 1, offset=16)
        self.edge_base = 16 + (self.n + 1) * 4
        self.edges = np.frombuffer(
            self.mm, dtype="<u4", count=self.m, offset=self.edge_base
        )


def normalize_endings(rows: list) -> list:
    """Backfill compact fields when reading an index written by an older build."""
    for r in rows:
        if "l1" not in r:
            counts = r.get("c") or []
            r["l1"] = counts[1] if len(counts) > 1 else 0
        if "n" not in r:
            counts = r.get("c") or []
            r["n"] = sum(counts[:255])
    return rows


def build_endings(graph_dir: str, index_dir: str, out: str) -> dict:
    meta_path = os.path.join(index_dir, "metadata.jsonl")
    rows = []
    with open(meta_path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            j = json.loads(line)
            counts = j["counts"]
            reachable = j["reachable"]
            mean = sum(d * counts[d] for d in range(len(counts))) / reachable
            rows.append(
                {
                    "i": j["target_idx"],
                    "t": j["title"],
                    "p": j["page_id"],
                    "d": j["max_distance"],
                    # The browser only needs layer 1 and the mean.  Full 256-way
                    # counts live in the .wtd header; keeping them here doubled
                    # the critical download on phones.
                    "l1": counts[1] if len(counts) > 1 else 0,
                    "b": j["file_bytes"],
                    "m": round(mean, 4),
                    "n": reachable,
                    "u": j["unreachable"],
                }
            )
    rows.sort(key=lambda r: r["t"].encode("utf-8"))
    path = os.path.join(out, "endings.json.gz")
    write_gz(path, json.dumps(rows, ensure_ascii=False, separators=(",", ":")).encode())
    log(f"endings: {len(rows)} rows, {os.path.getsize(path) / 1e6:.2f} MB gz")
    return {"rows": rows, "path": path}


def build_unreachable(endings_dir: str, index_dir: str, out: str) -> dict:
    """Write the node ids that have no path to any ending.

    Every table in this snapshot marks the same unreachable core, except a few
    anomalous endings (for example, articles with no inlinks) that mark almost
    every node unreachable.  Pick the table with the smallest unreachable count
    so an outlier cannot poison the browser's exclusion list.
    """
    rows = []
    with open(os.path.join(index_dir, "metadata.jsonl"), encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    if not rows:
        raise ValueError("no ending metadata found")
    row = min(
        rows,
        key=lambda r: (
            int(r.get("unreachable", r.get("u", 0))),
            int(r["target_idx"]),
        ),
    )
    idx = row["target_idx"]
    path = os.path.join(endings_dir, f"{idx & 0xFF:02x}", f"{idx}.wtd")
    with open(path, "rb") as f:
        raw = f.read(WTD.size)
        if len(raw) != WTD.size:
            raise ValueError(f"{path}: truncated header")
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
        payload = f.read(compressed_size)
    if magic != WTD_MAGIC or version != 1:
        raise ValueError(f"{path}: bad header")
    if target != idx:
        raise ValueError(f"{path}: target mismatch")
    dist = zstd_decompress(payload, uncompressed_size) if flags & 1 else payload
    if len(dist) != n:
        raise ValueError(f"{path}: bad payload size")
    ids = np.flatnonzero(np.frombuffer(dist, dtype=np.uint8) == 255).tolist()
    data = {
        "count": len(ids),
        "source": idx,
        "source_title": row["title"],
        "ids": ids,
    }
    out_path = os.path.join(out, "unreachable.json.gz")
    write_gz(out_path, json.dumps(data, separators=(",", ":")).encode())
    log(
        f"unreachable: {len(ids)} nodes from table {idx} "
        f"({row['title']}), {os.path.getsize(out_path)} bytes gz"
    )
    return data


def build_compare(diffs_dir: str, out: str, old_manifest_path: str,
                  snapshot: str, new_mean: float) -> dict | None:
    """Summarize per-ending distance changes between two snapshots.

    ``wtb diff`` writes one small JSON next to every .wdx delta table.  This
    function folds those into one browser-friendly file.  The .wdx files
    themselves stay in the ``diffs/`` dataset directory and are fetched lazily
    only when a visitor opens a comparison.
    """
    summary_path = os.path.join(diffs_dir, "summary.json")
    if not exists(summary_path):
        log("compare: no diffs/summary.json, skipping comparison data")
        return None
    with open(summary_path, encoding="utf-8") as f:
        summary = json.load(f)
    rows = []
    for path in glob.glob(os.path.join(diffs_dir, "*", "*.json")):
        with open(path, encoding="utf-8") as f:
            j = json.load(f)
        rows.append(
            {
                "i": j["target_idx"],
                "oi": j["old_target_idx"],
                "t": j["title"],
                "p": j["page_id"],
                "nm": j["new_max"],
                "om": j["old_max"],
                "nr": j["new_reachable"],
                "or": j["old_reachable"],
                "common": j["common"],
                "u": j["unchanged"],
                "f": j["faster"],
                "s": j["slower"],
                "c": j["changed"],
                "a": j["old_absent"],
                "br": j["became_reachable"],
                "bu": j["became_unreachable"],
                "cr": j["common_reachable"],
                "mo": round(j["mean_old"], 6),
                "mn": round(j["mean_new"], 6),
                "md": round(j["mean_delta"], 6),
                "nj": j["net_jump"],
                "dh": j["delta_hist"],
            }
        )
    rows.sort(key=lambda r: r["i"])
    old_snapshot = ""
    old_mean = None
    if exists(old_manifest_path):
        with open(old_manifest_path, encoding="utf-8") as f:
            old_manifest = json.load(f)
        old_snapshot = old_manifest.get("snapshot", "")
        old_mean = old_manifest.get("mean_distance")
    totals = {
        key: sum(r[key] for r in rows)
        for key in ("u", "f", "s", "c", "a", "br", "bu")
    }
    cr = sum(r["cr"] for r in rows)
    totals["mean_delta"] = (
        round(sum(r["md"] * r["cr"] for r in rows) / cr, 6) if cr else 0.0
    )
    data = {
        "old_snapshot": old_snapshot or "previous",
        "new_snapshot": snapshot,
        "old_articles": summary["old_articles"],
        "new_articles": summary["new_articles"],
        "common": summary["common"],
        "added": summary["added"],
        "removed": summary["removed"],
        "endings": len(rows),
        "old_mean_distance": old_mean,
        "new_mean_distance": new_mean,
        "totals": totals,
        "rows": rows,
    }
    path = os.path.join(out, "compare.json.gz")
    write_gz(path, json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode(), level=9)
    log(
        f"compare: {len(rows)} endings, {totals['c']:,} changed article distances, "
        f"{os.path.getsize(path) / 1e6:.2f} MB gz"
    )
    return data


def build_title_chunks(titles: Titles, out: str, workers: int, skip: bool) -> dict:
    directory = os.path.join(out, "titles")
    os.makedirs(directory, exist_ok=True)
    chunk = (titles.n + N_TITLE_CHUNKS - 1) // N_TITLE_CHUNKS
    index = []

    def make(c: int) -> None:
        start = c * chunk
        end = min(titles.n, start + chunk)
        lines = []
        for u in range(start, end):
            lines.append(f"{u}\t{titles.get(u)}")
        raw = ("\n".join(lines) + "\n").encode("utf-8")
        write_gz(os.path.join(directory, f"{c:04d}.gz"), raw)
        index.append((c, start, end, titles.get(start)))

    todo = [
        c
        for c in range(N_TITLE_CHUNKS)
        if not (skip and exists(os.path.join(directory, f"{c:04d}.gz")))
    ]
    log(f"titles: chunk size {chunk}, {len(todo)} chunks to build")
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futures = [ex.submit(make, c) for c in todo]
        for i, fut in enumerate(futures, 1):
            fut.result()
            if i % 32 == 0 or i == len(futures):
                log(f"titles: {i}/{len(futures)}")
    # Re-scan existing chunks so a resumed build still writes the full index.
    index = []
    for c in range(N_TITLE_CHUNKS):
        start = c * chunk
        end = min(titles.n, start + chunk)
        index.append({"c": c, "start": start, "end": end, "first": titles.get(start)})
    idx = {"nodes": titles.n, "chunk_nodes": chunk, "chunks": index}
    write_atomic(os.path.join(directory, "index.json"), json.dumps(idx).encode())
    return idx


def build_pageid_buckets(pageids_path: str, out: str, workers: int, skip: bool) -> dict:
    with open(pageids_path, "rb") as f:
        magic, n = struct.unpack("<4sI", f.read(8))
        if magic != b"WTP1":
            raise ValueError("bad pageids magic")
        pageids = np.frombuffer(f.read(n * 4), dtype="<u4", count=n)
    directory = os.path.join(out, "pageids")
    os.makedirs(directory, exist_ok=True)

    def make(b: int) -> int:
        mask = (pageids & 0x3FF) == b
        ps = pageids[mask]
        us = np.flatnonzero(mask).astype("<u4")
        order = np.argsort(ps, kind="stable")
        pairs = np.empty((len(ps), 2), dtype="<u4")
        pairs[:, 0] = ps[order]
        pairs[:, 1] = us[order]
        write_gz(os.path.join(directory, f"{b:03x}.gz"), pairs.tobytes())
        return len(ps)

    todo = [
        b
        for b in range(N_PAGEID_BUCKETS)
        if not (skip and exists(os.path.join(directory, f"{b:03x}.gz")))
    ]
    log(f"pageids: {len(todo)} buckets to build")
    total = 0
    with ThreadPoolExecutor(max_workers=workers) as ex:
        for i, count in enumerate(ex.map(make, todo), 1):
            total += count
            if i % 32 == 0 or i == len(todo):
                log(f"pageids: {i}/{len(todo)}")
    return {"nodes": int(n), "buckets": N_PAGEID_BUCKETS, "entries": total}


def forward_raw(fwd: Forward, c: int, chunk: int) -> bytes:
    start = c * chunk
    end = min(fwd.n, start + chunk)
    count = end - start
    if count <= 0:
        # The final shard can start past the last node when the chunk size
        # rounds up.  Keep a valid empty shard so every advertised index has
        # a file; the browser never requests it.
        return struct.pack("<II", start, 0) + struct.pack("<I", 0)
    a = int(fwd.off[start])
    b = int(fwd.off[end])
    seg = fwd.edges[a:b].astype(np.uint32, copy=True)
    if len(seg):
        delta = np.empty_like(seg)
        delta[0] = seg[0]
        delta[1:] = seg[1:] - seg[:-1]
        starts = fwd.off[start + 1 : end].astype(np.int64) - a
        # A chunk can end with articles that have no out-links.  Their start
        # offset equals the end of the chunk, which is not a valid index into
        # seg; they need no first-edge marker.
        starts = starts[starts < len(seg)]
        if len(starts):
            delta[starts] = seg[starts]
    else:
        delta = seg
    header = struct.pack("<II", start, count)
    offsets = (fwd.off[start : end + 1] - a).astype("<u4").tobytes()
    return header + offsets + delta.tobytes()


def build_forward_chunks(forward_path: str, out: str, workers: int, skip: bool) -> dict:
    fwd = Forward(forward_path)
    directory = os.path.join(out, "forward")
    os.makedirs(directory, exist_ok=True)
    chunk = (fwd.n + N_FORWARD_CHUNKS - 1) // N_FORWARD_CHUNKS
    log(f"forward: chunk size {chunk}, build directory {directory}")
    todo = [
        c
        for c in range(N_FORWARD_CHUNKS)
        if not (skip and exists(os.path.join(directory, f"{c:04d}.gz")))
    ]
    if skip:
        log(f"forward: {N_FORWARD_CHUNKS - len(todo)} chunks already present")

    pending = []
    with ThreadPoolExecutor(max_workers=workers) as ex:
        for i, c in enumerate(todo, 1):
            raw = forward_raw(fwd, c, chunk)
            pending.append(
                ex.submit(write_gz, os.path.join(directory, f"{c:04d}.gz"), raw)
            )
            while len(pending) >= workers * 3:
                pending.pop(0).result()
            if i % 64 == 0 or i == len(todo):
                log(f"forward: submitted {i}/{len(todo)}")
        for fut in pending:
            fut.result()
    idx = {
        "nodes": fwd.n,
        "edges": fwd.m,
        "chunk_nodes": chunk,
        "chunks": N_FORWARD_CHUNKS,
        "encoding": "u32 delta per source node; u32 offsets from chunk edge base",
        "header": "u32 start_node, u32 n_nodes, (n_nodes+1) u32 offsets, edges",
    }
    write_atomic(os.path.join(directory, "index.json"), json.dumps(idx).encode())
    return idx


def top_in_degree(graph_dir: str, titles: Titles, k: int = 12) -> list:
    path = os.path.join(graph_dir, "reverse.bin")
    with open(path, "rb") as f:
        magic, n, m = struct.unpack("<4sIQ", f.read(16))
        if magic != b"WTR1":
            raise ValueError("bad reverse magic")
        off = np.frombuffer(f.read((n + 1) * 4), dtype="<u4", count=n + 1)
    deg = np.diff(off)
    top = np.argpartition(deg, -k)[-k:]
    top = top[np.argsort(deg[top])[::-1]]
    return [{"title": titles.get(int(u)), "in_degree": int(deg[u])} for u in top]


def graph_meta(path: str) -> dict:
    out = {}
    if not os.path.exists(path):
        return out
    for line in open(path, encoding="utf-8"):
        parts = line.strip().split(None, 1)
        if len(parts) == 2:
            out[parts[0]] = parts[1]
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--graph", default="graph")
    ap.add_argument("--endings", default="endings")
    ap.add_argument("--index", default="index")
    ap.add_argument("--diffs", default="diffs")
    ap.add_argument("--old-manifest", default="archive/2026-11-01/site_data/manifest.json")
    ap.add_argument("--out", default="site_data")
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--skip-existing", action="store_true")
    ap.add_argument(
        "--dataset-base",
        default=DATASET_BASE,
        help="base URL for data/endings/diffs directories (default: HF dataset)",
    )
    ap.add_argument("--wiki", default="en", help="wiki id (en, pl, ...)")
    ap.add_argument("--language", default="en", help="content language code")
    ap.add_argument("--wiki-name", default="English Wikipedia")
    ap.add_argument(
        "--wiki-url",
        default="https://en.wikipedia.org/wiki/",
        help="base article URL for links",
    )
    ap.add_argument(
        "--concepts",
        default="",
        help="optional cross-wiki concept comparison file inside --out",
    )
    ap.add_argument(
        "--data-path",
        default="site",
        help="dataset subdirectory advertised as data_base (default: site)",
    )
    ap.add_argument(
        "--endings-path",
        default="endings",
        help="dataset subdirectory advertised as endings_base (default: endings)",
    )
    ap.add_argument(
        "--diffs-path",
        default="diffs",
        help="dataset subdirectory advertised as diffs_base (default: diffs)",
    )
    ap.add_argument(
        "--only",
        default="endings,titles,pageids,forward,unreachable,compare",
        help="comma separated: endings,titles,pageids,forward,unreachable,compare",
    )
    args = ap.parse_args(argv)
    only = {x.strip() for x in args.only.split(",") if x.strip()}
    dataset_base = args.dataset_base.rstrip("/")
    os.makedirs(args.out, exist_ok=True)

    t0 = time.time()
    titles = Titles(os.path.join(args.graph, "titles.bin"))
    log(f"graph: {titles.n:,} articles")

    endings = None
    if "endings" in only:
        endings = build_endings(args.graph, args.index, args.out)
    if "unreachable" in only:
        build_unreachable(args.endings, args.index, args.out)
    if "titles" in only:
        build_title_chunks(titles, args.out, args.workers, args.skip_existing)
    if "pageids" in only:
        build_pageid_buckets(
            os.path.join(args.graph, "pageids.bin"), args.out, args.workers,
            args.skip_existing,
        )
    if "forward" in only:
        build_forward_chunks(
            os.path.join(args.graph, "forward.bin"), args.out, args.workers,
            args.skip_existing,
        )

    if endings is None:
        path = os.path.join(args.out, "endings.json.gz")
        if exists(path):
            endings = {
                "rows": json.loads(gzip.decompress(open(path, "rb").read())),
                "path": path,
            }
        else:
            raise SystemExit("endings.json.gz missing; rebuild with --only endings")

    rows = normalize_endings(endings["rows"])
    compressed = sum(r["b"] for r in rows)
    # Every table marks the same nodes as unable to reach any ending.  A few
    # endings can have no inlinks (so their own table reaches only itself);
    # averaging the per-table reach would undercount the graph's reachable
    # set, so take the smallest unreachable count instead.
    unreachable = min(int(r["u"]) for r in rows)
    reachable = int(titles.n) - unreachable
    weighted_num = sum(r["m"] * r["n"] for r in rows)
    weighted_den = sum(r["n"] for r in rows)
    hist = {}
    for r in rows:
        hist[str(r["d"])] = hist.get(str(r["d"]), 0) + 1
    top_layer1 = sorted(rows, key=lambda r: r["l1"], reverse=True)[:8]
    top_mean = sorted(rows, key=lambda r: r["m"])[:5]
    slowest = sorted(rows, key=lambda r: r["d"], reverse=True)[:6]
    gm = graph_meta(os.path.join(args.graph, "meta.txt"))
    try:
        dump_date = int(gm.get("dump_date", "0"))
    except ValueError:
        dump_date = 0
    if dump_date >= 20000101:
        snapshot = f"{dump_date // 10000:04d}-{dump_date // 100 % 100:02d}-{dump_date % 100:02d}"
    else:
        snapshot = "unknown"
    mean_distance = round(weighted_num / weighted_den, 4)

    manifest = {
        "name": "Wikipedia Speedrun Tablebases",
        "tagline": "Every article, every click, measured backwards.",
        "wiki": args.wiki,
        "language": args.language,
        "wiki_name": args.wiki_name,
        "wiki_url": args.wiki_url.rstrip("/") + "/",
        "snapshot": snapshot,
        "dump_date": dump_date,
        "generated_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "articles": int(titles.n),
        "endings": len(rows),
        "endings_bytes": compressed,
        "endings_uncompressed_bytes": int(titles.n) * len(rows),
        "max_distance_histogram": hist,
        "mean_distance": mean_distance,
        "reachable": reachable,
        "unreachable": unreachable,
        "top_in_degree": top_in_degree(args.graph, titles),
        "top_layer1": [
            {"title": r["t"], "idx": r["i"], "layer1": r["l1"], "mean": r["m"]}
            for r in top_layer1
        ],
        "closest_endings": [
            {"title": r["t"], "idx": r["i"], "mean": r["m"]} for r in top_mean
        ],
        "deepest_endings": [
            {"title": r["t"], "idx": r["i"], "max": r["d"]} for r in slowest
        ],
        "unreachable_file": "unreachable.json.gz",
        "compare_file": "compare.json.gz",
        "chunking": {
            "title_chunks": N_TITLE_CHUNKS,
            "pageid_buckets": N_PAGEID_BUCKETS,
            "forward_chunks": N_FORWARD_CHUNKS,
        },
        "dataset_base": dataset_base,
        "data_base": dataset_base + "/" + args.data_path.strip("/"),
        "endings_base": dataset_base + "/" + args.endings_path.strip("/"),
        "diffs_base": dataset_base + "/" + args.diffs_path.strip("/"),
        "graph_meta": gm,
    }
    if args.concepts:
        manifest["concepts_file"] = args.concepts.strip("/")
    if "compare" in only:
        compare = build_compare(
            args.diffs, args.out, args.old_manifest, snapshot, mean_distance
        )
        if compare:
            manifest["previous_snapshot"] = compare["old_snapshot"]
            manifest["compare"] = {
                "old_articles": compare["old_articles"],
                "new_articles": compare["new_articles"],
                "common": compare["common"],
                "added": compare["added"],
                "removed": compare["removed"],
                "endings": compare["endings"],
                "old_mean_distance": compare["old_mean_distance"],
                "new_mean_distance": compare["new_mean_distance"],
                "totals": compare["totals"],
            }

    path = os.path.join(args.out, "manifest.json")
    write_atomic(path, json.dumps(manifest, ensure_ascii=False, indent=2).encode())
    log(f"manifest: {os.path.getsize(path)} bytes")
    log(f"done in {time.time() - t0:.1f}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
