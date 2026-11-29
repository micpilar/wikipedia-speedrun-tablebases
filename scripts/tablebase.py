#!/usr/bin/env python3
"""Read Wikipedia speedrun tablebases directly from Python.

This is a dependency-free reader for the binary formats described in
docs/FORMAT.md.  It memory-maps the graph and decompresses one .wtd table at a
time with libzstd (via ctypes), so it needs no third-party packages.

Examples:

    from tablebase import Graph, Tablebase

    g = Graph("graph")
    tb = Tablebase(g, "endings", "Wheat")
    print(tb.distance("Bread"))          # 1
    print(tb.path("Bread"))              # [Bread, Wheat]
    for i in tb.layer(1):                # articles one click from Wheat
        print(g.title(i))

Command line:

    python3 scripts/tablebase.py --end Wheat --counts
    python3 scripts/tablebase.py --end Wheat --start Bread
    python3 scripts/tablebase.py --end Wheat --layer 1 --limit 20
    python3 scripts/tablebase.py --end Wheat --export layers/wheat
"""

from __future__ import annotations

import argparse
import ctypes
import ctypes.util
import gzip
import mmap
import os
import struct
import sys

NONE = 0xFFFFFFFF
UNREACHABLE = 255

# ---------------------------------------------------------------------------
# libzstd
# ---------------------------------------------------------------------------

_libzstd = None


def _zstd():
    global _libzstd
    if _libzstd is None:
        name = ctypes.util.find_library("zstd") or "libzstd.so.1"
        lib = ctypes.CDLL(name)
        lib.ZSTD_decompress.restype = ctypes.c_size_t
        lib.ZSTD_decompress.argtypes = [
            ctypes.c_void_p,
            ctypes.c_size_t,
            ctypes.c_void_p,
            ctypes.c_size_t,
        ]
        lib.ZSTD_isError.restype = ctypes.c_uint
        lib.ZSTD_isError.argtypes = [ctypes.c_size_t]
        lib.ZSTD_getErrorName.restype = ctypes.c_char_p
        lib.ZSTD_getErrorName.argtypes = [ctypes.c_size_t]
        _libzstd = lib
    return _libzstd


def zstd_decompress(src: bytes, size: int) -> bytes:
    lib = _zstd()
    dst = ctypes.create_string_buffer(size)
    got = lib.ZSTD_decompress(dst, size, src, len(src))
    if lib.ZSTD_isError(got):
        raise ValueError("zstd: " + lib.ZSTD_getErrorName(got).decode())
    if got != size:
        raise ValueError(f"zstd: expected {size} bytes, got {got}")
    return dst.raw[:got]


# ---------------------------------------------------------------------------
# title normalization
# ---------------------------------------------------------------------------


def normalize_title(title: str) -> str:
    """Match MediaWiki's database normalization for namespace-0 titles."""
    s = title.replace("_", " ")
    if s and "a" <= s[0] <= "z":
        s = s[0].upper() + s[1:]
    return s


class _Mmap:
    def __init__(self, path):
        self.path = path
        self.file = open(path, "rb")
        self.mm = mmap.mmap(self.file.fileno(), 0, access=mmap.ACCESS_READ)

    def close(self):
        self.mm.close()
        self.file.close()


# ---------------------------------------------------------------------------
# graph
# ---------------------------------------------------------------------------


class Graph:
    """The article link graph written by `wtb build`."""

    def __init__(self, directory="graph"):
        self.directory = directory
        self.titles = self._titles(os.path.join(directory, "titles.bin"))
        self.all_titles = self._all_titles(os.path.join(directory, "all_titles.bin"))
        self.pageids = self._pageids(os.path.join(directory, "pageids.bin"))
        self.forward = self._csr(os.path.join(directory, "forward.bin"), b"WTF1")
        self.reverse = self._csr(os.path.join(directory, "reverse.bin"), b"WTR1")
        self.n = self.forward[3]
        if self.reverse[3] != self.n or self.reverse[4] != self.forward[4]:
            raise ValueError("forward/reverse graph size mismatch")
        if self.titles[2] != self.n or self.pageids[1] != self.n:
            raise ValueError("titles/pageids size mismatch")

    # -- loaders ----------------------------------------------------------

    @staticmethod
    def _titles(path):
        m = _Mmap(path)
        magic, n = struct.unpack_from("<4sI", m.mm, 0)
        if magic != b"WTT1":
            raise ValueError(f"{path}: bad magic")
        off = struct.unpack_from(f"<{n + 1}Q", m.mm, 8)
        blob = 8 + (n + 1) * 8
        return m, off, n, blob

    @staticmethod
    def _all_titles(path):
        m = _Mmap(path)
        magic, n = struct.unpack_from("<4sI", m.mm, 0)
        if magic != b"WTA1":
            raise ValueError(f"{path}: bad magic")
        off = struct.unpack_from(f"<{n + 1}Q", m.mm, 8)
        idx_base = 8 + (n + 1) * 8
        blob = idx_base + n * 4
        return m, off, n, idx_base, blob

    @staticmethod
    def _pageids(path):
        m = _Mmap(path)
        magic, n = struct.unpack_from("<4sI", m.mm, 0)
        if magic != b"WTP1":
            raise ValueError(f"{path}: bad magic")
        base = 8
        return m, n, base

    @staticmethod
    def _csr(path, magic):
        m = _Mmap(path)
        mg, n, edges = struct.unpack_from("<4sIQ", m.mm, 0)
        if mg != magic:
            raise ValueError(f"{path}: bad magic")
        want = 16 + (n + 1) * 4 + edges * 4
        if len(m.mm) != want:
            raise ValueError(f"{path}: size mismatch")
        off_base = 16
        edge_base = off_base + (n + 1) * 4
        return m, off_base, edge_base, n, edges

    # -- queries ----------------------------------------------------------

    def title(self, u: int) -> str:
        _, off, n, blob = self.titles
        if not 0 <= u < n:
            raise IndexError(u)
        return self.titles[0].mm[blob + off[u] : blob + off[u + 1]].decode(
            "utf-8", "replace"
        )

    def page_id(self, u: int) -> int:
        return struct.unpack_from("<I", self.pageids[0].mm, self.pageids[2] + u * 4)[0]

    def resolve(self, title: str):
        """Return the article node for a title/redirect, or None."""
        key = normalize_title(title.strip()).encode("utf-8")
        m, off, n, idx_base, blob = self.all_titles
        lo, hi = 0, n
        while lo < hi:
            mid = (lo + hi) // 2
            t = m.mm[blob + off[mid] : blob + off[mid + 1]]
            if t < key:
                lo = mid + 1
            else:
                hi = mid
        if lo < n:
            t = m.mm[blob + off[lo] : blob + off[lo + 1]]
            if t == key:
                idx = struct.unpack_from("<I", m.mm, idx_base + lo * 4)[0]
                return None if idx == NONE else idx
        return None

    def out_links(self, u: int):
        _, off_base, edge_base, n, _ = self.forward
        mm = self.forward[0].mm
        a = struct.unpack_from("<I", mm, off_base + u * 4)[0]
        b = struct.unpack_from("<I", mm, off_base + (u + 1) * 4)[0]
        return struct.unpack_from(f"<{b - a}I", mm, edge_base + a * 4)

    def in_links(self, u: int):
        _, off_base, edge_base, n, _ = self.reverse
        mm = self.reverse[0].mm
        a = struct.unpack_from("<I", mm, off_base + u * 4)[0]
        b = struct.unpack_from("<I", mm, off_base + (u + 1) * 4)[0]
        return struct.unpack_from(f"<{b - a}I", mm, edge_base + a * 4)

    def out_degree(self, u: int) -> int:
        _, off_base, _, _, _ = self.forward
        mm = self.forward[0].mm
        a = struct.unpack_from("<I", mm, off_base + u * 4)[0]
        b = struct.unpack_from("<I", mm, off_base + (u + 1) * 4)[0]
        return b - a

    def close(self):
        for item in (self.titles, self.all_titles, self.pageids, self.forward, self.reverse):
            item[0].close()


# ---------------------------------------------------------------------------
# tablebase
# ---------------------------------------------------------------------------

WTD = struct.Struct("<4sIIIIBBHQQ256IQQ")
WTD_MAGIC = b"WTD1"


class Tablebase:
    """One ending's distance table."""

    def __init__(self, graph: Graph, endings_dir: str, end):
        self.graph = graph
        if isinstance(end, int):
            self.target = end
        else:
            idx = graph.resolve(end)
            if idx is None:
                raise KeyError(f"cannot resolve ending: {end}")
            self.target = idx
        self.file = os.path.join(
            endings_dir, f"{self.target & 0xFF:02x}", f"{self.target}.wtd"
        )
        self._load()

    def _load(self):
        with open(self.file, "rb") as f:
            raw = f.read(WTD.size)
            if len(raw) != WTD.size:
                raise ValueError(f"{self.file}: truncated header")
            fields = WTD.unpack(raw)
        (
            magic,
            version,
            self.article_count,
            self.target_idx,
            self.target_page_id,
            self.max_distance,
            flags,
            reserved,
            self.uncompressed_size,
            self.compressed_size,
            *rest,
        ) = fields
        if magic != WTD_MAGIC:
            raise ValueError(f"{self.file}: bad magic")
        if version != 1:
            raise ValueError(f"{self.file}: unsupported version {version}")
        if self.target_idx != self.target:
            raise ValueError(f"{self.file}: target mismatch")
        if self.article_count != self.graph.n:
            raise ValueError(f"{self.file}: graph size mismatch")
        self.counts = list(rest[:256])
        self.build_time_ms, self.dump_date = rest[256], rest[257]
        with open(self.file, "rb") as f:
            f.seek(WTD.size)
            payload = f.read(self.compressed_size)
        if len(payload) != self.compressed_size:
            raise ValueError(f"{self.file}: truncated payload")
        if flags & 1:
            self.dist = zstd_decompress(payload, self.uncompressed_size)
        else:
            self.dist = payload
        if len(self.dist) != self.graph.n:
            raise ValueError(f"{self.file}: bad payload size")

    # -- queries ----------------------------------------------------------

    def distance(self, start) -> int:
        u = self.graph.resolve(start) if isinstance(start, str) else start
        if u is None:
            raise KeyError(f"cannot resolve start: {start}")
        return self.dist[u]

    def layer(self, d: int):
        """Yield node ids at exactly distance d, in title order."""
        dist = self.dist
        for u in range(self.graph.n):
            if dist[u] == d:
                yield u

    def path(self, start):
        """Return a shortest node-id path from start to the ending."""
        u = self.graph.resolve(start) if isinstance(start, str) else start
        if u is None:
            raise KeyError(f"cannot resolve start: {start}")
        d = self.dist[u]
        if d == UNREACHABLE:
            return None
        path = [u]
        while d > 0:
            best = None
            for v in self.graph.out_links(u):
                if self.dist[v] == d - 1 and (best is None or v < best):
                    best = v
            if best is None:
                raise ValueError(f"inconsistent tablebase at node {u}")
            path.append(best)
            u = best
            d -= 1
        return path

    def export_layers(self, directory: str, max_layer: int = UNREACHABLE):
        """Write each non-empty layer to <directory>/layer-NNN.tsv.gz."""
        os.makedirs(directory, exist_ok=True)
        files = {}
        try:
            for u in range(self.graph.n):
                d = self.dist[u]
                if d > max_layer:
                    continue
                f = files.get(d)
                if f is None:
                    f = gzip.open(
                        os.path.join(directory, f"layer-{d:03d}.tsv.gz"),
                        "wt",
                        encoding="utf-8",
                        compresslevel=6,
                    )
                    files[d] = f
                f.write(f"{u}\t{self.graph.page_id(u)}\t{self.graph.title(u)}\n")
        finally:
            for f in files.values():
                f.close()
        return len(files)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--graph", default="graph")
    ap.add_argument("--endings", default="endings")
    ap.add_argument("--end", required=True, help="ending article title")
    ap.add_argument("--start", help="print a shortest path from this article")
    ap.add_argument("--counts", action="store_true")
    ap.add_argument("--layer", type=int, help="list articles at this distance")
    ap.add_argument("--limit", type=int, default=20, help="0 = unlimited (default 20)")
    ap.add_argument("--export", metavar="DIR", help="write all layers as .tsv.gz")
    ap.add_argument("--max-layer", type=int, default=UNREACHABLE)
    args = ap.parse_args(argv)

    g = Graph(args.graph)
    tb = Tablebase(g, args.endings, args.end)

    print(f"target: {g.title(tb.target)}")
    print(f"target_idx: {tb.target}")
    print(f"page_id: {tb.target_page_id}")
    print(f"articles: {tb.article_count}")
    print(f"max_distance: {tb.max_distance}")
    print(f"reachable: {tb.article_count - tb.counts[UNREACHABLE]}")
    print(f"unreachable: {tb.counts[UNREACHABLE]}")
    print(f"compressed: {tb.compressed_size} bytes")

    if args.counts:
        for d in range(tb.max_distance + 1):
            print(f"{d:3d} {tb.counts[d]:10d}")
        print(f"{'inf':>3} {tb.counts[UNREACHABLE]:10d}")

    if args.start:
        path = tb.path(args.start)
        if path is None:
            print(f"no path from {args.start} to {g.title(tb.target)}")
        else:
            print(f"path from {args.start} to {g.title(tb.target)}: {len(path) - 1} clicks")
            for i, u in enumerate(path):
                print(f"{i:3d}  {g.title(u)}")

    if args.layer is not None:
        total = 0
        shown = 0
        for u in tb.layer(args.layer):
            total += 1
            if args.limit and shown >= args.limit:
                continue
            print(g.title(u))
            shown += 1
        print(
            f"layer {args.layer}: {total} articles"
            + (" (output truncated)" if args.limit and total > shown else ""),
            file=sys.stderr,
        )

    if args.export:
        n = tb.export_layers(args.export, args.max_layer)
        print(f"wrote {n} layer files to {args.export}")

    g.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
