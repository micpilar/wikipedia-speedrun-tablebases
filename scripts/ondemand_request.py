#!/usr/bin/env python3
"""Parse a GitHub issue (or workflow_dispatch input) into an on-demand request.

The workflow only trusts issues opened by the repository owner or a
collaborator, so this script also reports whether the request is allowed.
Outputs are written to $GITHUB_OUTPUT in the key=value format used by Actions.
"""

from __future__ import annotations

import json
import os
import re
import sys

PREFIX = "[ending]"
TRUSTED = {"OWNER", "MEMBER", "COLLABORATOR"}
MAX_TITLE = 200


def clean_title(raw: str) -> str:
    return re.sub(r"\s+", " ", raw.replace("_", " ")).strip()


def main() -> int:
    event_path = os.environ.get("GITHUB_EVENT_PATH")
    if not event_path:
        print("GITHUB_EVENT_PATH is not set", file=sys.stderr)
        return 2
    with open(event_path, encoding="utf-8") as f:
        event = json.load(f)

    valid = True
    reason = ""
    issue_number = ""
    request_id = ""

    if event.get("issue"):
        issue = event["issue"]
        issue_number = str(issue.get("number", ""))
        title = issue.get("title", "")
        association = issue.get("author_association", "")
        if not title.lower().startswith(PREFIX):
            valid = False
            reason = f"Issue titles must start with `{PREFIX}`."
        elif association not in TRUSTED:
            valid = False
            reason = "Only repository maintainers can request on-demand tables."
        ending = title[len(PREFIX) :] if title.lower().startswith(PREFIX) else ""
        body = issue.get("body") or ""
        m = re.search(r"Request ID:\s*([A-Za-z0-9_-]+)", body)
        if m:
            request_id = m.group(1)
        if not request_id:
            request_id = f"issue-{issue_number}"
    else:
        # workflow_dispatch
        inputs = event.get("inputs") or {}
        ending = inputs.get("ending", "")
        request_id = f"manual-{event.get('run_id', 'local')}"

    ending = clean_title(ending)
    if valid:
        if not ending:
            valid = False
            reason = f"Add an article title after `{PREFIX}`."
        elif len(ending) > MAX_TITLE:
            valid = False
            reason = f"Article titles are limited to {MAX_TITLE} characters."
        elif any(ord(c) < 32 or ord(c) == 127 for c in ending):
            valid = False
            reason = "Article titles cannot contain control characters."

    outputs = {
        "valid": "true" if valid else "false",
        "ending": ending,
        "request_id": request_id,
        "issue_number": issue_number,
        "reason": reason,
    }
    out_path = os.environ.get("GITHUB_OUTPUT")
    lines = "\n".join(f"{k}={v}" for k, v in outputs.items()) + "\n"
    if out_path:
        with open(out_path, "a", encoding="utf-8") as f:
            f.write(lines)
    else:
        sys.stdout.write(lines)
    if valid:
        print(f"request: {ending!r} ({request_id})", file=sys.stderr)
    else:
        print(f"invalid request: {reason}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
