#!/usr/bin/env python3
"""Maintain the on-demand ending index published next to the tablebases.

The index is a small JSON document:

    {"version": 1, "updated_utc": "...", "endings": [entry, ...]}

Each entry describes one `.wtd` file in `ondemand/`.  The site merges these
entries into its ending search, so a computed table behaves exactly like a
precomputed one.

Commands:
    check --index FILE --title TITLE [--dump-date YYYYMMDD] [--out FILE]
    add   --index FILE --entry FILE --out FILE [--dump-date YYYYMMDD]
    entry --wtd FILE --json FILE --request-id ID [--issue N]
          [--requested-title TITLE] [--wiki en|pl] --out FILE
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
from datetime import datetime, timezone


def now_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def norm_title(title: str) -> str:
    return re.sub(r"\s+", " ", str(title).replace("_", " ")).strip()


def title_key(title: str) -> str:
    return norm_title(title).casefold()


def load_index(path: str) -> dict:
    if not path or not os.path.exists(path) or os.path.getsize(path) == 0:
        return {"version": 1, "updated_utc": "", "endings": []}
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict) or not isinstance(data.get("endings"), list):
        raise ValueError(f"{path}: not an on-demand index")
    data.setdefault("version", 1)
    data.setdefault("updated_utc", "")
    return data


def write_json(path: str, data: dict) -> None:
    parent = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(parent, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".index.", suffix=".json", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def entry_titles(entry: dict) -> set[str]:
    keys = {title_key(entry.get("title", ""))}
    for key in ("requested_title",):
        if entry.get(key):
            keys.add(title_key(entry[key]))
    for alias in entry.get("aliases") or []:
        if alias:
            keys.add(title_key(alias))
    keys.discard("")
    return keys


def find_entry(index: dict, title: str, dump_date: str = "") -> dict | None:
    key = title_key(title)
    if not key:
        return None
    for entry in index["endings"]:
        if key not in entry_titles(entry):
            continue
        if dump_date and str(entry.get("dump_date") or "") != str(dump_date):
            continue
        return entry
    return None


def cmd_check(args: argparse.Namespace) -> int:
    index = load_index(args.index)
    entry = find_entry(index, args.title, args.dump_date)
    result = {"found": entry is not None, "entry": entry}
    text = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
    if args.out:
        write_json(args.out, result)
    else:
        sys.stdout.write(text)
    return 0


def merge_entry(index: dict, entry: dict, dump_date: str = "") -> dict:
    """Insert ``entry``, replacing the same table or title.

    When ``dump_date`` is set, entries from other snapshots are dropped: the
    index must only describe tables that match the current graph.
    """
    if not entry.get("title") or entry.get("idx") is None:
        raise ValueError("entry needs at least title and idx")

    key = title_key(entry["title"])
    idx = int(entry["idx"])
    kept = []
    for old in index["endings"]:
        if dump_date and str(old.get("dump_date") or "") != str(dump_date):
            continue
        if int(old.get("idx", -1)) == idx or key in entry_titles(old):
            continue
        kept.append(old)
    kept.append(entry)
    kept.sort(key=lambda e: title_key(e.get("title", "")))
    index["endings"] = kept
    index["updated_utc"] = now_utc()
    return index


def make_entry(
    wtd: str,
    meta_path: str,
    request_id: str,
    issue: str = "",
    requested_title: str = "",
    wiki: str = "",
) -> dict:
    """Build one index entry from a generated ``.wtd`` and its JSON metadata."""
    with open(meta_path, encoding="utf-8") as f:
        meta = json.load(f)
    title = norm_title(meta.get("title", ""))
    if not title:
        raise ValueError(f"{meta_path}: missing title")
    requested = norm_title(requested_title or title)
    aliases = []
    if title_key(requested) != title_key(title):
        aliases.append(requested)
    entry = {
        "title": title,
        "requested_title": requested,
        "aliases": aliases,
        "idx": int(meta["target_idx"]),
        "page_id": int(meta["page_id"]),
        "max": int(meta["max_distance"]),
        "counts": [int(x) for x in meta["counts"]],
        "reachable": int(meta["reachable"]),
        "unreachable": int(meta["unreachable"]),
        "bytes": os.path.getsize(wtd),
        "dump_date": int(meta.get("dump_date") or 0),
        "bfs_ms": int(meta.get("bfs_ms") or 0),
        "generated_utc": meta.get("generated_utc") or now_utc(),
        "request_id": request_id,
        "issue": int(issue) if issue else None,
    }
    if wiki:
        entry["wiki"] = wiki
    return entry


def cmd_add(args: argparse.Namespace) -> int:
    index = load_index(args.index)
    with open(args.entry, encoding="utf-8") as f:
        entry = json.load(f)
    merge_entry(index, entry, args.dump_date)
    write_json(args.out, index)
    print(f"index: {len(index['endings'])} ending(s), wrote {args.out}", file=sys.stderr)
    return 0


def cmd_entry(args: argparse.Namespace) -> int:
    entry = make_entry(
        args.wtd,
        args.json,
        args.request_id,
        args.issue,
        args.requested_title,
        args.wiki,
    )
    write_json(args.out, entry)
    print(f"entry: {entry['title']} (idx {entry['idx']})", file=sys.stderr)
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)

    c = sub.add_parser("check")
    c.add_argument("--index", required=True)
    c.add_argument("--title", required=True)
    c.add_argument("--dump-date", default="")
    c.add_argument("--out")
    c.set_defaults(func=cmd_check)

    a = sub.add_parser("add")
    a.add_argument("--index", required=True)
    a.add_argument("--entry", required=True)
    a.add_argument("--out", required=True)
    a.add_argument("--dump-date", default="")
    a.set_defaults(func=cmd_add)

    e = sub.add_parser("entry")
    e.add_argument("--wtd", required=True)
    e.add_argument("--json", required=True)
    e.add_argument("--request-id", required=True)
    e.add_argument("--issue", default="")
    e.add_argument("--requested-title", default="")
    e.add_argument("--wiki", default="")
    e.add_argument("--out", required=True)
    e.set_defaults(func=cmd_entry)
    return p


def main() -> int:
    args = build_parser().parse_args()
    try:
        return args.func(args)
    except Exception as exc:
        print(f"ondemand_index: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
