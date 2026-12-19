#!/usr/bin/env python3
"""Shared queue helpers for on-demand ending requests.

The GitHub issue tracker is the queue.  This module lists requests, parses
titles, and enforces the per-author cooldown used by both the laptop worker and
the GitHub Actions fallback.

A request is an open issue whose title starts with ``[ending]``.  The site
opens these issues with a pre-filled body; anyone with a GitHub account may
submit one.  Compute is serialized by the worker, and each author is limited to
one submission every ``--cooldown`` seconds (10 by default) and a small number
of open requests.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import subprocess
import sys
from datetime import datetime, timezone

PREFIX = "[ending]"
WIKIS = ("en", "pl")
MAX_TITLE = 200
PROCESSING_LABEL = "ondemand-processing"
DONE_LABEL = "ondemand-done"
FAILED_LABEL = "ondemand-failed"


def part_label(kind: str, wiki: str) -> str:
    """Per-wiki state label used to coordinate combined requests."""
    return f"ondemand-{kind}-{wiki}"


def clean_title(raw: str) -> str:
    return re.sub(r"\s+", " ", str(raw).replace("_", " ")).strip()


def valid_title(title: str) -> bool:
    """Check the documented limits on article titles."""
    if not title or len(title) > MAX_TITLE:
        return False
    return not any(ord(c) < 32 or ord(c) == 127 for c in title)


def issue_ending(title: str) -> str:
    """Return the requested title, accepting ``[ending]`` and ``[ending pl]``."""
    match = re.match(r"\[ending(?:\s+(?:en|pl))?\]", str(title), re.I)
    if not match:
        return ""
    return clean_title(str(title)[match.end() :])


def parse_wiki(body: str) -> str:
    """Read the ``Wiki: en|pl`` line written by the site.

    Requests created before Polish support have no line and are English.
    """
    m = re.search(r"^\s*Wiki:\s*(en|pl)\b", body or "", re.I | re.M)
    return m.group(1).lower() if m else ""


def issue_wiki(title: str, body: str = "") -> str:
    explicit = parse_wiki(body)
    if explicit:
        return explicit
    m = re.match(r"\[ending\s+(en|pl)\]", str(title), re.I)
    return m.group(1).lower() if m else "en"


def parse_start_title(body: str) -> str:
    """Extract the start title from the site's ``Requested from`` URL."""
    m = re.search(r"Requested from\s+(\S+)", body or "")
    if not m:
        return ""
    from urllib.parse import parse_qs, urlparse

    url = urlparse(m.group(1))
    fragment = url.fragment
    query = fragment.partition("?")[2] or url.query
    values = parse_qs(query).get("start") or []
    return clean_title(values[0]) if values else ""


def parse_request_id(body: str, issue_number: str = "") -> str:
    m = re.search(r"Request ID:\s*([A-Za-z0-9_-]+)", body or "")
    if m:
        return m.group(1)
    return f"issue-{issue_number}" if issue_number else ""


def parse_wiki_blocks(body: str) -> list[dict]:
    """Read ``Wiki:`` metadata blocks from an issue body.

    A combined request has one block per wiki, for example::

        Wiki: en
        Ending: Anthrax
        Start: Poland
        Request ID: od-...-en

        Wiki: pl
        Ending: Wąglik
        Start: Polska
        Request ID: od-...-pl

    Legacy single-wiki bodies start with ``Wiki: en`` and only carry a Request
    ID and a ``Requested from`` URL; they parse as one block too.
    """
    blocks: list[dict] = []
    current: dict | None = None
    for raw in (body or "").splitlines():
        line = raw.strip()
        m = re.match(r"Wiki:\s*(en|pl)\b", line, re.I)
        if m:
            current = {"wiki": m.group(1).lower()}
            blocks.append(current)
            continue
        if current is None:
            continue
        m = re.match(r"Ending:\s*(.+)$", line, re.I)
        if m:
            current["ending"] = clean_title(m.group(1))
            continue
        m = re.match(r"Start:\s*(.+)$", line, re.I)
        if m:
            current["start_title"] = clean_title(m.group(1))
            continue
        m = re.match(r"Request ID:\s*([A-Za-z0-9_-]+)", line, re.I)
        if m:
            current.setdefault("request_id", m.group(1))
            continue
    return blocks


def parse_request_entries(
    title: str, body: str, issue_number: str = ""
) -> list[dict]:
    """Return one work item per requested wiki.

    A single-wiki issue yields one entry, preserving the original protocol.
    A combined issue yields an entry for each ``Wiki:`` block, with its own
    ending title, start title and request id.  The per-wiki ``Ending:``,
    ``Start:`` and ``Request ID:`` fields take precedence over the issue title
    and the legacy ``Requested from`` URL.
    """
    fallback_ending = issue_ending(title)
    legacy_start = parse_start_title(body)
    legacy_id = parse_request_id(body, issue_number)
    blocks = parse_wiki_blocks(body)
    entries: list[dict] = []
    seen: set[str] = set()
    for block in blocks:
        wiki = block.get("wiki", "")
        if wiki not in WIKIS or wiki in seen:
            continue
        # The issue title is only an ending fallback for legacy single-wiki
        # requests.  In a combined request it is the combined title, not a
        # valid article, so a block without Ending: must not inherit it.
        ending = clean_title(
            block.get("ending") or (fallback_ending if len(blocks) == 1 else "")
        )
        if not ending:
            continue
        seen.add(wiki)
        entries.append(
            {
                "wiki": wiki,
                "ending": ending,
                "start_title": clean_title(
                    block.get("start_title") or legacy_start
                ),
                "request_id": block.get("request_id") or legacy_id,
            }
        )
    if not entries and fallback_ending:
        entries.append(
            {
                "wiki": issue_wiki(title, body),
                "ending": fallback_ending,
                "start_title": legacy_start,
                "request_id": legacy_id,
            }
        )
    return entries


def parse_time(value: str) -> datetime:
    return datetime.fromisoformat(str(value).replace("Z", "+00:00"))


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def utc_stamp() -> str:
    return now_utc().strftime("%Y-%m-%dT%H:%M:%SZ")


def request_key(item: dict) -> tuple[datetime, int]:
    """Order requests by creation time, then issue number.

    GitHub timestamps have one-second resolution, so the issue number breaks
    ties.  Without it, two issues created in the same second would both look
    like the "first" submission and bypass the cooldown.
    """
    return (parse_time(item["createdAt"]), int(item.get("number", 0)))


def gh_json(args: list[str]) -> object:
    proc = subprocess.run(
        ["gh", *args], check=True, capture_output=True, text=True
    )
    return json.loads(proc.stdout)


def list_open_requests(repo: str, limit: int = 1000) -> list[dict]:
    data = gh_json(
        [
            "issue",
            "list",
            "--repo",
            repo,
            "--state",
            "open",
            "--limit",
            str(limit),
            "--json",
            "number,title,author,createdAt,updatedAt,labels,body,state",
        ]
    )
    out = []
    for item in data:
        title = item.get("title", "")
        body = item.get("body") or ""
        entries = parse_request_entries(title, body, str(item.get("number", "")))
        if not entries:
            continue
        entries.sort(key=lambda entry: WIKIS.index(entry["wiki"]))
        multi = len(entries) > 1
        wikis = [entry["wiki"] for entry in entries]
        for entry in entries:
            row = dict(item)
            row["ending"] = entry["ending"]
            row["wiki"] = entry["wiki"]
            row["author_login"] = (item.get("author") or {}).get("login", "")
            row["label_names"] = {
                x.get("name", "") for x in item.get("labels") or []
            }
            row["request_id"] = entry["request_id"]
            row["start_title"] = entry["start_title"]
            row["multi"] = multi
            row["wikis"] = list(wikis)
            row["parts"] = [dict(part) for part in entries]
            out.append(row)
    out.sort(key=request_key)
    return out


def author_requests(repo: str, login: str, limit: int = 1000) -> list[dict]:
    data = gh_json(
        [
            "issue",
            "list",
            "--repo",
            repo,
            "--author",
            login,
            "--state",
            "all",
            "--limit",
            str(limit),
            "--json",
            "number,title,createdAt,state,labels",
        ]
    )
    out = []
    for item in data:
        ending = issue_ending(item.get("title", ""))
        if not ending:
            continue
        item["ending"] = ending
        out.append(item)
    return out


def rate_check(
    repo: str,
    author: str,
    issue_number: int,
    created_at: str,
    cooldown: int = 10,
    max_open: int = 3,
) -> dict:
    """Return whether a request may run now.

    ``cooldown`` spaces a user's *submissions* by that many seconds.  It is
    measured from the issue timestamps, not from when the worker happens to
    look at the queue, so a backlog cannot let one author flood the queue.
    """
    if not author:
        return {
            "allow": False,
            "reason": "missing_author",
            "wait_seconds": 0,
            "open_count": 0,
        }
    created = parse_time(created_at)
    current = (created, int(issue_number))
    requests = author_requests(repo, author)
    previous = [r for r in requests if request_key(r) < current]
    wait = 0
    if previous:
        last = max(previous, key=request_key)
        delta = (created - parse_time(last["createdAt"])).total_seconds()
        wait = max(0, math.ceil(cooldown - delta))
    open_count = sum(
        1
        for r in requests
        if r.get("state") == "OPEN" and int(r.get("number", -1)) != int(issue_number)
    )
    if wait > 0:
        return {
            "allow": False,
            "reason": "cooldown",
            "wait_seconds": wait,
            "open_count": open_count,
        }
    if open_count >= max_open:
        return {
            "allow": False,
            "reason": "too_many_open",
            "wait_seconds": 0,
            "open_count": open_count,
        }
    return {"allow": True, "reason": "ok", "wait_seconds": 0, "open_count": open_count}


def ensure_labels(repo: str) -> None:
    labels = [
        (PROCESSING_LABEL, "FBCA04", "The local worker or Actions is computing this table"),
        (DONE_LABEL, "0E8A16", "The table was published"),
        (FAILED_LABEL, "D93F0B", "The request could not be computed"),
    ]
    for wiki, name in (("en", "English"), ("pl", "Polish")):
        labels.extend(
            [
                (
                    part_label("processing", wiki),
                    "FBCA04",
                    f"The {name} table in this request is being computed",
                ),
                (
                    part_label("done", wiki),
                    "0E8A16",
                    f"The {name} table in this request was published",
                ),
                (
                    part_label("failed", wiki),
                    "D93F0B",
                    f"The {name} table in this request could not be computed",
                ),
            ]
        )
    # One list call instead of trying to create all nine labels on every
    # Actions drain (each existing-label create is a wasted API round trip).
    existing: set[str] = set()
    try:
        proc = subprocess.run(
            [
                "gh",
                "label",
                "list",
                "--repo",
                repo,
                "--limit",
                "1000",
                "--json",
                "name",
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        existing = {
            str(item.get("name", ""))
            for item in json.loads(proc.stdout or "[]")
        }
    except Exception:
        # If listing fails, fall back to attempting every create.
        existing = set()
    for name, color, description in labels:
        if name in existing:
            continue
        subprocess.run(
            [
                "gh",
                "label",
                "create",
                name,
                "--repo",
                repo,
                "--color",
                color,
                "--description",
                description,
            ],
            check=False,
            capture_output=True,
            text=True,
        )


def add_label(repo: str, issue: int, label: str) -> None:
    subprocess.run(
        ["gh", "issue", "edit", str(issue), "--repo", repo, "--add-label", label],
        check=True,
        capture_output=True,
        text=True,
    )


def remove_label(repo: str, issue: int, label: str) -> None:
    subprocess.run(
        ["gh", "issue", "edit", str(issue), "--repo", repo, "--remove-label", label],
        check=False,
        capture_output=True,
        text=True,
    )


def comment(repo: str, issue: int, body: str) -> None:
    subprocess.run(
        ["gh", "issue", "comment", str(issue), "--repo", repo, "--body", body],
        check=True,
        capture_output=True,
        text=True,
    )


def close(repo: str, issue: int) -> None:
    subprocess.run(
        ["gh", "issue", "close", str(issue), "--repo", repo],
        check=True,
        capture_output=True,
        text=True,
    )


def issue_state(repo: str, issue: int) -> tuple[set[str], str]:
    """Return the current labels and state of one issue."""
    data = gh_json(
        [
            "issue",
            "view",
            str(issue),
            "--repo",
            repo,
            "--json",
            "labels,state",
        ]
    )
    labels = {x.get("name", "") for x in data.get("labels") or []}
    return labels, str(data.get("state") or "")


def set_variable(repo: str, name: str, value: str) -> bool:
    proc = subprocess.run(
        ["gh", "variable", "set", name, "--repo", repo, "--body", value],
        check=False,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        print(f"ondemand_queue: cannot set {name}: {proc.stderr.strip()}", file=sys.stderr)
        return False
    return True


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("check")
    c.add_argument("--repo", required=True)
    c.add_argument("--author", required=True)
    c.add_argument("--issue", required=True, type=int)
    c.add_argument("--created", required=True)
    c.add_argument("--cooldown", type=int, default=10)
    c.add_argument("--max-open", type=int, default=3)
    l = sub.add_parser("list")
    l.add_argument("--repo", required=True)
    sub.add_parser("labels").add_argument("--repo", required=True)
    args = p.parse_args()

    try:
        if args.cmd == "check":
            result = rate_check(
                args.repo,
                args.author,
                args.issue,
                args.created,
                cooldown=args.cooldown,
                max_open=args.max_open,
            )
            print(json.dumps(result, ensure_ascii=False))
            return 0
        if args.cmd == "list":
            requests = list_open_requests(args.repo)
            print(json.dumps(requests, ensure_ascii=False, indent=2))
            return 0
        if args.cmd == "labels":
            ensure_labels(args.repo)
            print("labels ready", file=sys.stderr)
            return 0
    except Exception as exc:
        print(json.dumps({"allow": False, "reason": "error", "error": str(exc)}))
        return 1
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
