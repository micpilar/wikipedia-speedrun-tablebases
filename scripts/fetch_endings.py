#!/usr/bin/env python3
"""Fetch Wikipedia's vital-article lists and write one title per line.

The resulting file is the default ending set for the tablebase generator.
Level 3 is a good starter set (~1,000 endings); level 4 is the full set
(~10,000 endings) used by several speedrun sites.
"""

import argparse
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

UA = "WikipediaSpeedrunTablebase/1.0 (research; https://en.wikipedia.org/wiki/Wikipedia:Vital_articles)"
API = "https://en.wikipedia.org/w/index.php?title={}&action=raw"

LEVEL4_SUBLISTS = [
    "People",
    "History",
    "Geography",
    "Arts",
    "Everyday_life",
    "Philosophy_and_religion",
    "Society_and_social_sciences",
    "Biology_and_health_sciences",
    "Physical_sciences",
    "Mathematics",
    "Technology",
]

EXCLUDED = re.compile(
    r"^(File|Image|Category|Wikipedia|Portal|Template|Help|Talk|Special|MediaWiki|Module|Draft):",
    re.I,
)


def fetch(title: str, retries: int = 8) -> str:
    url = API.format(urllib.parse.quote(title.replace(" ", "_"), safe="/:"))
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    delay = 2.0
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            if e.code in (429, 503):
                time.sleep(delay)
                delay = min(delay * 2, 60)
                continue
            raise
    raise RuntimeError(f"failed to fetch {title}")


def strip_templates(s: str) -> str:
    # Iteratively remove innermost {{...}} templates.  This is enough for the
    # icon/count templates used by the vital-article lists.
    prev = None
    while prev != s:
        prev = s
        s = re.sub(r"\{\{[^{}]*\}\}", "", s)
    return s


def parse_titles(wikitext: str) -> list[str]:
    titles: list[str] = []
    for line in wikitext.splitlines():
        if not re.match(r"^[#*]+\s", line):
            continue
        s = re.sub(r"<!--.*?-->", "", line)
        s = strip_templates(s)
        s = re.sub(r"'{2,5}", "", s)
        title = None
        for m in re.finditer(r"\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]", s):
            cand = m.group(1).strip()
            if EXCLUDED.match(cand):
                continue
            title = cand
            break
        if title is None:
            title = re.sub(r"^[#*]+\s*", "", s).strip()
            title = re.sub(r"\s*\(.*$", "", title).strip().rstrip(".,;:")
        if title and len(title) <= 200:
            titles.append(title)
    # Stable de-duplication.
    return list(dict.fromkeys(titles))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--level", type=int, choices=(3, 4), default=3)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    pages = (
        ["Wikipedia:Vital articles/Level 3"]
        if args.level == 3
        else ["Wikipedia:Vital articles/Level 4/" + s for s in LEVEL4_SUBLISTS]
    )
    all_titles: list[str] = []
    for page in pages:
        print(f"fetching {page}", file=sys.stderr)
        all_titles.extend(parse_titles(fetch(page)))
        time.sleep(0.5)
    all_titles = list(dict.fromkeys(all_titles))
    with open(args.out, "w", encoding="utf-8") as f:
        for t in all_titles:
            f.write(t + "\n")
    print(f"wrote {len(all_titles)} titles to {args.out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
