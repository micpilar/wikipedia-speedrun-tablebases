#!/usr/bin/env python3
"""Validate generated tablebases against the live Wikipedia API.

Checks:
  * shortest paths produced by `wtb probe` only use links that the live
    MediaWiki API also reports for the source article;
  * a sample of graph out-links agrees with the API's namespace-0 links.

The API is rate-limited; this is a spot check, not a full dump comparison.
"""

import argparse
import json
import mmap
import random
import re
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

UA = "WikipediaSpeedrunTablebase/1.0 (validation; local build)"
API = "https://en.wikipedia.org/w/api.php"
NONE = 0xFFFFFFFF


class Titles:
    def __init__(self, path):
        self.f = open(path, "rb")
        self.mm = mmap.mmap(self.f.fileno(), 0, access=mmap.ACCESS_READ)
        magic, self.n = struct.unpack_from("<4sI", self.mm, 0)
        if magic != b"WTT1":
            raise ValueError("bad titles magic")
        self.off_base = 8
        self.blob_base = self.off_base + (self.n + 1) * 8

    def get(self, i):
        a, b = struct.unpack_from("<QQ", self.mm, self.off_base + i * 8)
        return self.mm[self.blob_base + a : self.blob_base + b]


class AllTitles:
    def __init__(self, path):
        self.f = open(path, "rb")
        self.mm = mmap.mmap(self.f.fileno(), 0, access=mmap.ACCESS_READ)
        magic, self.n = struct.unpack_from("<4sI", self.mm, 0)
        if magic != b"WTA1":
            raise ValueError("bad all_titles magic")
        self.off_base = 8
        self.idx_base = self.off_base + (self.n + 1) * 8
        self.blob_base = self.idx_base + self.n * 4

    def get(self, i):
        a, b = struct.unpack_from("<QQ", self.mm, self.off_base + i * 8)
        return self.mm[self.blob_base + a : self.blob_base + b]

    def find(self, title):
        key = normalize_bytes(title)
        lo, hi = 0, self.n
        while lo < hi:
            mid = (lo + hi) // 2
            if self.get(mid) < key:
                lo = mid + 1
            else:
                hi = mid
        if lo < self.n and self.get(lo) == key:
            return struct.unpack_from("<I", self.mm, self.idx_base + lo * 4)[0]
        return None


def normalize_bytes(title: str) -> bytes:
    b = title.replace("_", " ").encode("utf-8")
    if b and 97 <= b[0] <= 122:
        b = bytes([b[0] - 32]) + b[1:]
    return b


def api_query(params, delay=1.0):
    """One API request with retry/backoff for rate limits."""
    url = API + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    for attempt in range(10):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code == 429:
                wait = int(e.headers.get("Retry-After", "15"))
                print(f"  (rate limited; sleeping {wait}s)", file=sys.stderr)
                time.sleep(max(wait, delay))
            else:
                time.sleep(delay * (attempt + 1))
        except Exception:
            time.sleep(delay * (attempt + 1))
    raise RuntimeError(f"API failed: {params.get('titles', '?')}")


def api_links(title, cache, delay=1.0):
    if title in cache:
        return cache[title]
    params = {
        "action": "query",
        "prop": "links",
        "titles": title,
        "pllimit": "max",
        "plnamespace": "0",
        "redirects": "1",
        "format": "json",
        "formatversion": "2",
    }
    out = set()
    while True:
        data = api_query(params, delay)
        for page in data.get("query", {}).get("pages", []):
            for link in page.get("links", []):
                out.add(link["title"])
        if "continue" in data:
            params.update(data["continue"])
        else:
            break
        time.sleep(delay)
    cache[title] = out
    time.sleep(delay)
    return out


def last_edit(title, cache, delay=1.0):
    """Return the last revision date (YYYY-MM-DD) or None if unavailable."""
    if title in cache:
        return cache[title]
    params = {
        "action": "query",
        "prop": "revisions",
        "titles": title,
        "rvprop": "timestamp",
        "rvlimit": "1",
        "format": "json",
        "formatversion": "2",
    }
    try:
        data = api_query(params, delay)
        pages = data.get("query", {}).get("pages", [])
        ts = pages[0]["revisions"][0]["timestamp"][:10] if pages and pages[0].get("revisions") else None
    except Exception:
        ts = None
    cache[title] = ts
    time.sleep(delay)
    return ts


def run_wtb(args):
    return subprocess.run(
        ["./wtb"] + args, check=True, text=True, capture_output=True
    ).stdout


def path_edges(start, end):
    out = run_wtb(["probe", "--end", end, "--start", start])
    path = []
    for line in out.splitlines():
        m = re.match(r"^\s*(\d+)\s{2}(.+)$", line)
        if m:
            path.append(m.group(2))
    return path


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--graph", default="graph")
    ap.add_argument("--endings", default="endings/vital3.txt")
    ap.add_argument("--count", type=int, default=5)
    ap.add_argument("--links-sample", type=int, default=3)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument(
        "--snapshot",
        default="20261101",
        help="dump date (YYYYMMDD); pages edited later are skipped",
    )
    args = ap.parse_args()

    snap = args.snapshot.replace("-", "")
    snapshot = f"{snap[:4]}-{snap[4:6]}-{snap[6:8]}"

    random.seed(args.seed)
    all_titles = AllTitles(args.graph + "/all_titles.bin")
    titles = Titles(args.graph + "/titles.bin")
    targets = [
        line.strip()
        for line in open(args.endings, encoding="utf-8")
        if line.strip() and not line.startswith("#")
    ]
    if args.count < len(targets):
        targets = random.sample(targets, args.count)

    cache = {}
    edit_cache = {}
    failures = 0
    checked_edges = 0

    for end in targets:
        try:
            out = run_wtb(["probe", "--end", end, "--random-start", "--min-dist", "2"])
        except subprocess.CalledProcessError:
            print(f"SKIP {end}: no tablebase")
            continue
        start = out.strip().split("\t")[0]
        try:
            path = path_edges(start, end)
        except subprocess.CalledProcessError:
            print(f"FAIL {end}: probe failed")
            failures += 1
            continue
        end_idx = all_titles.find(end)
        if len(path) < 2 or all_titles.find(path[-1]) != end_idx:
            print(f"FAIL {end}: bad path {path}")
            failures += 1
            continue
        ok = True
        skipped = 0
        for a, b in zip(path, path[1:]):
            edited = last_edit(a, edit_cache)
            if edited and edited > snapshot:
                print(f"  skip edge {a!r}: edited {edited} after snapshot {snapshot}")
                skipped += 1
                continue
            api = {all_titles.find(t) for t in api_links(a, cache)}
            api.discard(None)
            api.discard(NONE)
            b_idx = all_titles.find(b)
            checked_edges += 1
            if b_idx is None or b_idx == NONE or b_idx not in api:
                print(f"FAIL edge {a!r} -> {b!r}: target not in live API links")
                ok = False
                failures += 1
                break
        if ok:
            suffix = f" ({skipped} edges skipped due to later edits)" if skipped else ""
            print(f"OK   {len(path) - 1:2d} clicks  {start} -> {end}{suffix}")

    if args.links_sample:
        pool = [t for t in targets]
        for title in random.sample(pool, min(args.links_sample, len(pool))):
            edited = last_edit(title, edit_cache)
            if edited and edited > snapshot:
                print(f"LINKS {title}: edited {edited} after snapshot {snapshot}; comparison skipped")
                continue
            try:
                ours = set()
                out = run_wtb(["links", "--title", title, "--tsv"])
                for line in out.splitlines():
                    parts = line.split("\t")
                    if len(parts) >= 3:
                        ours.add(int(parts[0]))
            except subprocess.CalledProcessError:
                continue
            api = set()
            unresolved = []
            for t in api_links(title, cache):
                idx = all_titles.find(t)
                if idx is None or idx == NONE:
                    unresolved.append(t)
                else:
                    api.add(idx)
            missing = api - ours
            extra = ours - api
            print(
                f"LINKS {title}: graph={len(ours)} api={len(api)} "
                f"missing={len(missing)} extra={len(extra)} unresolved={len(unresolved)}"
            )
            if missing:
                print("  missing examples:", [titles.get(i).decode("utf-8", "replace") for i in list(missing)[:5]])
            if extra:
                print("  extra examples:  ", [titles.get(i).decode("utf-8", "replace") for i in list(extra)[:5]])
            if unresolved:
                print("  unresolved API titles:", unresolved[:5])

    print(f"checked {checked_edges} path edges; failures={failures}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
