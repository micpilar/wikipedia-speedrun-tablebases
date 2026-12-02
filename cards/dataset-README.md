---
license: cc-by-sa-4.0
language:
- en
tags:
- wikipedia
- speedrun
- tablebase
- shortest-path
- graph
- knowledge-graph
pretty_name: Wikipedia Speedrun Tablebases (2026-11-01)
---

# Wikipedia Speedrun Tablebases

**Exact click distances from every English Wikipedia article to 10,029 endings.**

This dataset contains the complete reverse-BFS distance map for each ending in the
curated Level 3 + Level 4 [vital-article](https://en.wikipedia.org/wiki/Wikipedia:Vital_articles)
sets, built from the **2026-11-01** English Wikipedia SQL dumps.  For every article
and every ending it stores the minimum number of internal links that must be clicked
to reach that ending — one byte per article, not a heuristic.

- **7,260,698** article nodes
- **715,660,733** unique directed links
- **10,029** precomputed endings
- **12.46 GB** compressed tables (72.82 GB of `uint8` distances in memory)
- Mean distance **3.0531** clicks; observed maximum **6**
- **7,258,517** articles can reach every ending; **2,181** cannot

| | |
|---|---|
| Snapshot | English Wikipedia, 2026-11-01 |
| Source dumps | `page`, `redirect`, `linktarget`, `pagelinks` (MD5-verified) |
| Code | [github.com/micpilar/wikipedia-speedrun-tablebases](https://github.com/micpilar/wikipedia-speedrun-tablebases) |
| Live probe | [micpilar.github.io/wikipedia-speedrun-tablebases](https://micpilar.github.io/wikipedia-speedrun-tablebases/) |
| Static mirror | [huggingface.co/spaces/micpilar/wikipedia-speedrun-probe](https://huggingface.co/spaces/micpilar/wikipedia-speedrun-probe) |
| Format spec | [docs/FORMAT.md](https://github.com/micpilar/wikipedia-speedrun-tablebases/blob/main/docs/FORMAT.md) |

The browser probe runs entirely client-side: it fetches one ~1.2 MB table, decompresses
it with zstd in JavaScript, and reconstructs the shortest path by walking
the forward link graph.  No query server is involved.  Any other English Wikipedia
article can be requested from the site: a GitHub Actions workflow runs the same
reverse BFS, uploads the new table under `ondemand/`, and the page picks it up
automatically.  The same site can compare
the current snapshot with the previous one: `compare.json.gz` carries the summary,
and one small `.wdx` file per ending carries the exact per-article distance changes.

## Files

```
graph/
  titles.bin          node id -> article title (title-sorted node ids)
  all_titles.bin      every namespace-0 title -> final article node (redirects resolved)
  pageids.bin         Wikipedia page id by node id
  forward.bin         CSR out-links
  reverse.bin         CSR in-links
  meta.txt            build statistics

endings/
  00/…ff/            256 shards, keyed by target_idx & 0xff
  <target_idx>.wtd    header + zstd-compressed uint8 distance array
  <target_idx>.json   title, page id, layer counts, BFS time, file size
  vital3.txt          source Level 3 ending list
  vital4.txt          source Level 4 ending list

site/
  manifest.json       totals, histogram, examples, hashes
  endings.json.gz     the 10,029-row ending manifest used by the browser
  unreachable.json.gz sorted node ids with no path to any ending
  compare.json.gz     per-ending distance changes vs the previous dump
  titles/            256 gzip title chunks + index
  pageids/           256 gzip page-id buckets for O(log n) lookup
  forward/           4096 gzip delta-coded out-link chunks + index

ondemand/
  index.json          on-demand endings computed after the snapshot
  <node>.wtd          table produced by the GitHub Actions workflow
  <node>.json         metadata for that table

diffs/
  summary.json        graph-level counts for the snapshot pair
  00/…ff/            256 shards, keyed by the *new* ending node
  <node>.wdx          compact old-distance delta, one byte per new article
  <node>.json         faster/slower/added/removed counts for that ending

index/
  endings.tsv         one row per table: target_idx, page_id, title, maxima, bytes
  metadata.jsonl      one JSON object per table
  summary.json        aggregate totals
```

`<target_idx>` is the title-sorted node id of the ending.  A `.wtd` file for
`target_idx = 4615877` lives at `endings/c5/4615877.wtd`.

## Quick start

```sh
git clone https://github.com/micpilar/wikipedia-speedrun-tablebases
cd wikipedia-speedrun-tablebases

# full dataset (~20 GB) into an ignored folder
hf download micpilar/wikipedia-speedrun-tablebases \
  --repo-type dataset --local-dir wtb-data
```

To fetch only the graph plus one ending instead (about 6.3 GB):

```sh
hf download micpilar/wikipedia-speedrun-tablebases \
  --repo-type dataset \
  --include "graph/*" "endings/c5/4615877.*" "index/endings.tsv" \
  --local-dir wtb-data
```

### Query it

The Python reader has no third-party dependencies (it loads libzstd via `ctypes`):

```sh
python3 scripts/tablebase.py --graph wtb-data/graph --endings wtb-data/endings \
        --end Moon --start Pizza
# target: Moon
# target_idx: 4615877
# page_id: 19331
# ...
# path from Pizza to Moon: 3 clicks
#   0  Pizza
#   1  Bicerin
#   2  List of sovereign states
#   3  Moon
```

```python
import sys
sys.path.insert(0, "scripts")
from tablebase import Graph, Tablebase

g = Graph("wtb-data/graph")
tb = Tablebase(g, "wtb-data/endings", "Moon")

tb.distance("Pizza")                    # 3
[g.title(u) for u in tb.layer(1)][:5]   # articles one click from Moon
[g.title(u) for u in tb.path("Pizza")]  # ['Pizza', 'Bicerin', 'List of sovereign states', 'Moon']
```

Distances are `0` for the ending itself, `1–6` for reachable articles, and `255`
for articles with no path in this snapshot.  Layer `0` is the ending; layer `1`
is every article that links directly to it; layer `255` is unreachable.

## What counts as a click

- **One internal link = one click.**  Links are taken from the MediaWiki
  `pagelinks` table, so template, infobox, navbox and citation links are included.
- **Redirects resolve to their final article.**  A link to a redirect costs the same
  as a link to its target.
- **Only namespace-0 articles are nodes.**  Red links, categories, files, and other
  namespaces are excluded; duplicate and self-links are removed.
- **This is a snapshot.**  Articles edited after 2026-11-01 can differ from the live
  site.  The published diff shows exactly which distances changed in the next dump.  The 2,181 unreachable articles are a property of this snapshot's graph,
  not a claim about all time.

## Default ending set

The 10,029 endings are the resolved union of Wikipedia's
[Level 3](https://en.wikipedia.org/wiki/Wikipedia:Vital_articles/Level/3) and
[Level 4](https://en.wikipedia.org/wiki/Wikipedia:Vital_articles/Level/4) vital
articles.  Level 3 alone produced 1,003 tables (1.22 GB); Level 4 added the rest.
Source lists and resolution notes are in `endings/`.

Any article can be an ending.  The code's `wtb gen` command resolves the title,
runs a reverse BFS, and writes a new `.wtd` in seconds.

## Verification

- All four source dumps were checked against Wikimedia's MD5 sums.
- A 200-table payload sample was decompressed end-to-end and its distance
  histogram compared with the header (`scripts/verify_files.py`).
- Sample tables were checked for the BFS optimality condition
  `dist[u] = 1 + min(dist[v])` over all out-links (`wtb probe --check`).
- Random shortest paths were replayed against the live Wikipedia API, skipping
  pages edited after the snapshot (`scripts/validate.py`).

## License and attribution

The **code** is MIT-licensed.  The **data** is derived from English Wikipedia and is
distributed under
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/), the license of the
Wikipedia text from which the link graph is derived.  Wikipedia is a trademark of
the Wikimedia Foundation; this project is not affiliated with or endorsed by it.

Built by **DeepSeek V4.1 Flash** running in **OpenCode**, from a specification and
review by [@micpilar](https://github.com/micpilar).

```bibtex
@misc{wikipedia_speedrun_tablebases_2026,
  title  = {Wikipedia Speedrun Tablebases: exact click distances for 10,029 endings},
  author = {micpilar},
  year   = {2026},
  note   = {English Wikipedia 2026-11-01 dump; built with DeepSeek V4.1 Flash in OpenCode},
  url    = {https://github.com/micpilar/wikipedia-speedrun-tablebases}
}
```
