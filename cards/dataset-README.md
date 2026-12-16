---
license: cc-by-sa-4.0
language:
- en
- pl
tags:
- wikipedia
- speedrun
- tablebase
- shortest-path
- graph
- knowledge-graph
pretty_name: Wikipedia Speedrun Tablebases (2026-12-01)
---

# Wikipedia Speedrun Tablebases

**Exact click distances from every English and Polish Wikipedia article to a
curated ending.**

This dataset contains the complete reverse-BFS distance map for each ending in the
curated Level 3 + Level 4 [vital-article](https://en.wikipedia.org/wiki/Wikipedia:Vital_articles)
sets, built from the **2026-12-01** SQL dumps of English and Polish Wikipedia.
For every article and every ending it stores the minimum number of internal links
that must be clicked to reach that ending — one byte per article, not a heuristic.

The same static probe serves both wikis with an **EN / PL** switch and a
**Languages** view that compares graph statistics and per-concept mean distances.

| | English | Polish |
|---|---:|---:|
| Article nodes | **7,272,843** | **1,716,349** |
| Unique directed links | **717,825,622** | **105,509,472** |
| Precomputed endings | **10,029** | **9,391** |
| Compressed tables | **12.47 GB** | **2.76 GB** |
| Uncompressed `uint8` distances | **72.94 GB** | **16.12 GB** |
| Mean distance | **3.053** clicks | **3.189** clicks |
| Observed maximum | **6** clicks | **9** clicks |
| Reachable / unreachable | **7,270,652 / 2,191** | **1,715,699 / 650** |

| | |
|---|---|
| Snapshots | English and Polish Wikipedia, 2026-12-01 |
| Source dumps | `page`, `redirect`, `linktarget`, `pagelinks` (MD5-verified, both wikis) |
| Code | [github.com/micpilar/wikipedia-speedrun-tablebases](https://github.com/micpilar/wikipedia-speedrun-tablebases) |
| Live probe | [micpilar.github.io/wikipedia-speedrun-tablebases](https://micpilar.github.io/wikipedia-speedrun-tablebases/) |
| Static mirror | [micpilar-wikipedia-speedrun-probe.static.hf.space](https://micpilar-wikipedia-speedrun-probe.static.hf.space/) |
| Format spec | [docs/FORMAT.md](https://github.com/micpilar/wikipedia-speedrun-tablebases/blob/main/docs/FORMAT.md) |

The browser probe runs entirely client-side: it fetches one table (about 1.2 MB
for English, 0.3 MB for Polish), decompresses it with zstd in JavaScript, and
reconstructs the shortest path by walking the forward link graph. No query server
is involved. Any other article in **either wiki** can be requested from the site:
the matching local worker (or the GitHub Actions fallback) runs the same reverse
BFS, uploads the new table under `ondemand/` for English or `pl/ondemand/` for
Polish, and the page picks it up automatically. The two indexes are separate so
node ids never mix.

The English site can compare the current snapshot with the previous one:
`compare.json.gz` carries the summary, and one small `.wdx` file per ending carries
the exact per-article distance changes. Polish has one published snapshot, so the
Compare view and diff-only controls are hidden under `?wiki=pl`; the Languages view
is the cross-wiki comparison for this release.

## Files

```
graph/
  titles.bin          node id -> article title (title-sorted node ids)
  all_titles.bin      every namespace-0 title -> final article node (redirects resolved)
  pageids.bin         Wikipedia page id by node id
  forward.bin         CSR out-links
  reverse.bin         CSR in-links
  meta.txt            build statistics

endings-20261201/
  00/…ff/            256 shards, keyed by target_idx & 0xff
  <target_idx>.wtd    header + zstd-compressed uint8 distance array
  <target_idx>.json   title, page id, layer counts, BFS time, file size
  vital3.txt          source Level 3 ending list
  vital4.txt          source Level 4 ending list

site-20261201/
  manifest.json       totals, histogram, hashes
  endings.json.gz     the 10,029-row ending manifest used by the browser
  unreachable.json.gz sorted node ids with no path to any ending
  compare.json.gz     per-ending distance changes vs the previous dump
  titles/            1024 gzip title chunks + index
  pageids/           1024 gzip page-id buckets for O(log n) lookup
  forward/           8192 gzip delta-coded out-link chunks + index

site/manifest.json    stable pointer to the current release directories

ondemand/
  index.json          on-demand endings computed after the snapshot
  <node>.wtd          table produced by the local worker or Actions fallback
  <node>.json         metadata for that table

diffs-20261201/
  summary.json        graph-level counts for the snapshot pair
  00/…ff/            256 shards, keyed by the *new* ending node
  <node>.wdx          compact old-distance delta, one byte per new article
  <node>.json         faster/slower/added/removed counts for that ending

index/
  endings.tsv         one row per table: target_idx, page_id, title, maxima, bytes
  metadata.jsonl      one JSON object per table
  summary.json        aggregate totals

pl/
  graph/              same binary layout as the English graph
  endings-20261201/   Polish .wtd tables and per-ending JSON
  site-20261201/
    manifest.json     Polish totals, histogram, wiki metadata
    endings.json.gz   the 9,391-row Polish ending manifest
    concepts.json.gz  9,403 matched EN↔PL concepts with mean distances
    unreachable.json.gz
    titles/ pageids/ forward/
  manifest.json       stable pointer to the Polish release directories
```

The previous English release remains under `site/`, `endings/` and `diffs/` for
rollback. The stable `site/manifest.json` names the current directories, so
always follow its `data_base`, `endings_base` and `diffs_base` fields. The Polish
stable pointer is `pl/manifest.json`; it is uploaded last and names
`pl/site-20261201` and `pl/endings-20261201`. Polish has one snapshot, so no
`pl/diffs-20261201` is published yet.

`<target_idx>` is the title-sorted node id of the ending.  A `.wtd` file for
`target_idx = 4624112` lives at `endings-20261201/f0/4624112.wtd`.

## Quick start

```sh
git clone https://github.com/micpilar/wikipedia-speedrun-tablebases
cd wikipedia-speedrun-tablebases

# current release (~24 GB) into an ignored folder
hf download micpilar/wikipedia-speedrun-tablebases \
  --repo-type dataset \
  --include "graph/*" --include "endings-20261201/*" \
  --include "site-20261201/*" --include "diffs-20261201/*" \
  --include "index/*" --include "ondemand/*" --include "dumps/*" \
  --include "pl/*" --include "site/manifest.json" \
  --local-dir wtb-data
```

To fetch only the English graph plus one ending instead (about 6.3 GB):

```sh
hf download micpilar/wikipedia-speedrun-tablebases \
  --repo-type dataset \
  --include "graph/*" --include "endings-20261201/f0/4624112.*" \
  --include "index/endings.tsv" \
  --local-dir wtb-data
```

The Polish graph and one table are about 0.9 GB:

```sh
hf download micpilar/wikipedia-speedrun-tablebases \
  --repo-type dataset \
  --include "pl/graph/*" --include "pl/endings-20261201/e3/1151459.*" \
  --local-dir wtb-data
```

### Query it

The Python reader has no third-party dependencies (it loads libzstd via `ctypes`):

```sh
python3 scripts/tablebase.py --graph wtb-data/graph --endings wtb-data/endings-20261201 \
        --end Moon --start Pizza
# target: Moon
# target_idx: 4624112
# page_id: 19331
# ...
# path from Pizza to Moon: 3 clicks
#   0  Pizza
#   1  2010 United States tomato shortage
#   2  United States
#   3  Moon
```

```python
import sys
sys.path.insert(0, "scripts")
from tablebase import Graph, Tablebase

g = Graph("wtb-data/graph")
tb = Tablebase(g, "wtb-data/endings-20261201", "Moon")

tb.distance("Pizza")                    # 3
[g.title(u) for u in tb.layer(1)][:5]   # articles one click from Moon
[g.title(u) for u in tb.path("Pizza")]  # ['Pizza', '2010 United States tomato shortage', 'United States', 'Moon']
```

Polish:

```sh
python3 scripts/tablebase.py --graph wtb-data/pl/graph \
        --endings wtb-data/pl/endings-20261201 --end Perm --start Polska
# path from Polska to Perm: 2 clicks
#   0  Polska
#   1  Góry Stołowe
#   2  Perm
```

Distances are `0` for the ending itself, `1–N` for reachable articles (up to 6
in English, 9 in Polish), and `255` for articles with no path in this snapshot.
Layer `0` is the ending; layer `1` is every article that links directly to it;
layer `255` is unreachable.

## What counts as a click

- **One internal link = one click.**  Links are taken from the MediaWiki
  `pagelinks` table, so template, infobox, navbox and citation links are included.
- **Redirects resolve to their final article.**  A link to a redirect costs the same
  as a link to its target.
- **Only namespace-0 articles are nodes.**  Red links, categories, files, and other
  namespaces are excluded; duplicate and self-links are removed.
- **This is a snapshot.**  Articles edited after 2026-12-01 can differ from the live
  site.  The published diff shows exactly which distances changed in the next dump.  The 2,191 unreachable articles are a property of this snapshot's graph,
  not a claim about all time.

## Default ending set

The **10,029 English** endings are the resolved union of Wikipedia's
[Level 3](https://en.wikipedia.org/wiki/Wikipedia:Vital_articles/Level/3) and
[Level 4](https://en.wikipedia.org/wiki/Wikipedia:Vital_articles/Level/4) vital
articles. Level 3 alone produced 1,003 tables (1.23 GB); Level 4 added the rest.
Source lists and resolution notes are in `endings/`.

The **9,391 Polish** endings are the Polish equivalents of those vital articles
(`endings/vital_pl.txt`, 9,404 source lines, redirects resolved). The EN↔PL
mapping in `endings/vital_pl_map.tsv` has 9,403 concept rows; 12 Polish articles
are shared by more than one English concept. `pl/site-20261201/concepts.json.gz`
contains all 9,403 matched rows and their mean distances. Five Polish endings have
no inlinks in this snapshot, so their own tables reach only the ending itself;
random runs exclude them as destinations.

Any article can be an ending. The code's `wtb gen` command resolves the title,
runs a reverse BFS, and writes a new `.wtd` in seconds. The published site's
on-demand queue is open to everyone in both English and Polish, with one request
per 10 seconds per GitHub author; one combined issue can request both wikis.

## Verification

- All four source dumps were checked against Wikimedia's MD5 sums.
- A 200-table payload sample was decompressed end-to-end and its distance
  histogram compared with the header (`scripts/verify_files.py`).
- Sample tables were checked for the BFS optimality condition
  `dist[u] = 1 + min(dist[v])` over all out-links (`wtb probe --check`).
- Random shortest paths were replayed against the live Wikipedia API, skipping
  pages edited after the snapshot (`scripts/validate.py`).
- The Polish graph resolves 1,716,349 articles and 105,509,472 unique links;
  all 9,391 tables mark 650 shared unreachable nodes. `Polska → Perm` replays
  as 2 clicks, and `concepts.json.gz` matches all 9,403 mapped concepts.

## License and attribution

The **code** is MIT-licensed. The **data** is derived from English and Polish
Wikipedia and is distributed under
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/), the license of the
Wikipedia text from which the link graphs are derived. Wikipedia is a trademark of
the Wikimedia Foundation; this project is not affiliated with or endorsed by it.

Built by **DeepSeek V4.1 Flash** running in **OpenCode**, from a specification and
review by [@micpilar](https://github.com/micpilar).

```bibtex
@misc{wikipedia_speedrun_tablebases_2026,
  title  = {Wikipedia Speedrun Tablebases: exact click distances for English and Polish Wikipedia},
  author = {micpilar},
  year   = {2026},
  note   = {English and Polish Wikipedia 2026-12-01 dumps; built with DeepSeek V4.1 Flash in OpenCode},
  url    = {https://github.com/micpilar/wikipedia-speedrun-tablebases}
}
```
