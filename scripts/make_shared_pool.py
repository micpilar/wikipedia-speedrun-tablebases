#!/usr/bin/env python3
"""Build the semantic English <-> Polish article-pair pool for random runs.

The old pool matched identical title strings, which pairs the English article
"Anthrax" (the disease) with the Polish disambiguation page "Anthrax" instead of
the Polish article "Wąglik".  This script follows Wikipedia's interlanguage
links instead: every Polish article in the ``langlinks`` dump that links to an
English article and exists in both snapshots becomes one row.

Each row is ``[en_title, pl_title, mask]``.  ``mask`` says where the pair's
ending already has a precomputed table:

* ``0`` - neither wiki (both can offer an on-demand request),
* ``1`` - English only,
* ``2`` - Polish only,
* ``3`` - both.

The browser uses the same row for the start and the ending, so a dual probe can
show ``EN: A -> B`` and ``PL: C -> D`` at the same time.

    scripts/download_langlinks.sh
    python3 scripts/make_shared_pool.py

The full dump is only read locally.  The compact pool written here is the only
generated file intended for the web app; never upload the dump itself.
"""

from __future__ import annotations

import argparse
import gzip
import json
import random
import re
import struct
import time
from pathlib import Path

# MySQL dump escaping for varbinary/text values.  Titles normally contain only
# quotes and backslashes; the rest keeps the parser correct for unusual pages.
_UNESCAPE = {
    "0": "\0",
    "b": "\b",
    "n": "\n",
    "r": "\r",
    "t": "\t",
    "Z": "\x1a",
    "\\": "\\",
    "'": "'",
    '"': '"',
}
_ESCAPE_RE = re.compile(r"\\(.)", re.S)
_LINK_RE = re.compile(r"\((\d+),'en','((?:[^'\\]|\\.)*)'\)")


def log(message: str) -> None:
    print(message, flush=True)


def unescape(value: str) -> str:
    if "\\" not in value:
        return value
    return _ESCAPE_RE.sub(lambda m: _UNESCAPE.get(m.group(1), m.group(1)), value)


def read_langlinks(path: Path) -> dict[int, str]:
    """Return Polish page id -> English title for every non-empty ``en`` row."""
    links: dict[int, str] = {}
    started = time.time()
    with gzip.open(path, "rt", encoding="utf-8", errors="replace") as f:
        for line in f:
            if ",'en'," not in line:
                continue
            match = _LINK_RE.search(line)
            if not match:
                continue
            pid = int(match.group(1))
            title = unescape(match.group(2))
            if not title:
                continue
            if any(ord(ch) < 0x20 for ch in title):
                continue
            links[pid] = title
    log(f"langlinks: {len(links):,} Polish->English links in {time.time() - started:.1f}s")
    return links


def read_pageids(site: Path, wanted: dict[int, str]) -> dict[int, int]:
    """Keep only page-id -> node-index rows whose page is in the snapshot."""
    found: dict[int, int] = {}
    directory = site / "pageids"
    files = sorted(directory.glob("*.gz"))
    if not files:
        raise SystemExit(f"no page-id buckets under {directory}")
    for path in files:
        raw = gzip.open(path, "rb").read()
        if len(raw) % 8:
            raise SystemExit(f"bad page-id bucket size: {path}")
        for pid, idx in struct.iter_unpack("<II", raw):
            if pid in wanted:
                found[pid] = idx
    log(f"pageids: {len(found):,} linked pages are in the Polish snapshot")
    return found


def read_pl_titles(site: Path, needed: set[int]) -> dict[int, str]:
    """Read only the Polish titles whose node ids are needed by the join."""
    titles: dict[int, str] = {}
    directory = site / "titles"
    files = sorted(directory.glob("*.gz"))
    if not files:
        raise SystemExit(f"no title chunks under {directory}")
    for path in files:
        with gzip.open(path, "rt", encoding="utf-8") as f:
            for line in f:
                tab = line.find("\t")
                if tab < 0:
                    continue
                idx = int(line[:tab])
                if idx in needed:
                    titles[idx] = line[tab + 1 :].rstrip("\n")
    log(f"titles: {len(titles):,} Polish titles matched the page-id map")
    return titles


def read_endings(site: Path) -> set[str]:
    with gzip.open(site / "endings.json.gz", "rt", encoding="utf-8") as f:
        rows = json.load(f)
    return {row["t"] for row in rows if isinstance(row, dict) and row.get("t")}


def snapshot(site: Path) -> str:
    path = site / "manifest.json"
    if not path.exists():
        return ""
    with path.open(encoding="utf-8") as f:
        return str(json.load(f).get("snapshot", ""))


def iter_titles(site: Path):
    for path in sorted((site / "titles").glob("*.gz")):
        with gzip.open(path, "rt", encoding="utf-8") as f:
            for line in f:
                tab = line.find("\t")
                if tab >= 0:
                    yield line[tab + 1 :].rstrip("\n")


def build_pairs(
    idx_to_en: dict[int, tuple[str, int]],
    pl_titles: dict[int, str],
    en_site: Path,
    en_endings: set[str],
    pl_endings: set[str],
) -> list[list]:
    """Join the English title index with the semantic link map and add masks."""
    # One English article can be linked from several Polish pages (for example
    # a redirect target).  Prefer the oldest Polish page id, which is usually
    # the canonical article rather than a later duplicate or disambiguation.
    by_en: dict[str, tuple[int, str]] = {}
    for idx, (en_title, pid) in idx_to_en.items():
        pl_title = pl_titles.get(idx)
        if not pl_title:
            continue
        current = by_en.get(en_title)
        if current is None or pid < current[0]:
            by_en[en_title] = (pid, pl_title)
    log(f"join: {len(by_en):,} distinct English titles have a Polish candidate")

    pairs: list[list] = []
    seen: set[str] = set()
    for en_title in iter_titles(en_site):
        hit = by_en.get(en_title)
        if hit is None or en_title in seen:
            continue
        seen.add(en_title)
        _pid, pl_title = hit
        mask = (1 if en_title in en_endings else 0) | (2 if pl_title in pl_endings else 0)
        pairs.append([en_title, pl_title, mask])
    log(f"join: {len(pairs):,} pairs exist in both title indexes")
    return pairs


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument(
        "--langlinks",
        default=str(root / "dumps-pl" / "plwiki-20261201-langlinks.sql.gz"),
        help="Polish Wikipedia langlinks dump",
    )
    ap.add_argument("--en-site", default=str(root / "site_data"))
    ap.add_argument("--pl-site", default=str(root / "pl" / "site_data"))
    ap.add_argument("--out", default=str(root / "web" / "shared-pairs.json.gz"))
    ap.add_argument(
        "--sample",
        type=int,
        default=30000,
        help="random pairs whose ending is uncomputed in both wikis (mask 0)",
    )
    ap.add_argument("--seed", type=int, default=20261201)
    ap.add_argument(
        "--report-only",
        action="store_true",
        help="print mask counts without writing the pool",
    )
    args = ap.parse_args()

    langlinks = Path(args.langlinks)
    en_site, pl_site = Path(args.en_site), Path(args.pl_site)
    if not langlinks.exists():
        raise SystemExit(
            f"missing {langlinks}\nRun scripts/download_langlinks.sh first; "
            "the dump is never downloaded automatically."
        )

    pl_links = read_langlinks(langlinks)
    pid_to_idx = read_pageids(pl_site, pl_links)
    idx_to_en = {idx: (pl_links[pid], pid) for pid, idx in pid_to_idx.items()}
    pl_titles = read_pl_titles(pl_site, set(idx_to_en))
    en_endings = read_endings(en_site)
    pl_endings = read_endings(pl_site)
    pairs = build_pairs(idx_to_en, pl_titles, en_site, en_endings, pl_endings)

    counts = {0: 0, 1: 0, 2: 0, 3: 0}
    for _en, _pl, mask in pairs:
        counts[mask] += 1
    log(
        "masks: "
        + ", ".join(f"{name}={counts[mask]:,}" for name, mask in [
            ("neither", 0), ("EN only", 1), ("PL only", 2), ("both", 3)
        ])
    )

    known = [row for row in pairs if row[2] != 0]
    unknown = [row for row in pairs if row[2] == 0]
    rng = random.Random(args.seed)
    if args.sample > 0 and len(unknown) > args.sample:
        unknown = rng.sample(unknown, args.sample)
    kept = sorted(known + unknown, key=lambda row: row[0])
    log(f"pool: {len(kept):,} pairs ({len(known):,} with a precomputed ending, {len(unknown):,} without)")

    # Verify the bug that motivated the semantic pool is actually fixed.
    for en_title, pl_title, mask in kept:
        if en_title == "Anthrax":
            log(f"check: EN 'Anthrax' -> PL '{pl_title}' (mask {mask})")
            break

    if args.report_only:
        return 0

    payload = {
        "version": 2,
        "source": "plwiki langlinks",
        "snapshot_en": snapshot(en_site),
        "snapshot_pl": snapshot(pl_site),
        "pairs": kept,
    }
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.suffix == ".gz":
        with gzip.open(out, "wt", encoding="utf-8", compresslevel=9) as f:
            json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
            f.write("\n")
    else:
        with out.open("w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
            f.write("\n")
    log(f"wrote {out} ({out.stat().st_size:,} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
