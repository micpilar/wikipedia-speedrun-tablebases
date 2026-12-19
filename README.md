# Wikipedia Speedrun Tablebases

**How many clicks is it from any English or Polish Wikipedia article to a chosen
ending?** This repository answers that exactly, for **10,029 English** and
**9,391 Polish** endings, using precomputed distance tables built from the
**2026-12-01** dumps of both wikis.

[![WikiSpeed Tablebases](web/og.png)](https://micpilar.github.io/wikipedia-speedrun-tablebases/)

**Live probe:** [micpilar.github.io/wikipedia-speedrun-tablebases](https://micpilar.github.io/wikipedia-speedrun-tablebases/) ·
**Mirror:** [HF Static Space](https://micpilar-wikipedia-speedrun-probe.static.hf.space/) ·
**Data:** [Hugging Face dataset](https://huggingface.co/datasets/micpilar/wikipedia-speedrun-tablebases) ·
**Code:** [GitHub](https://github.com/micpilar/wikipedia-speedrun-tablebases)

In a Wikipedia speedrun you are given a start article and an ending article and may
only move by clicking links inside articles. This project builds each wiki's link
graph from the official Wikimedia SQL dumps and, for each ending, runs a reverse
breadth-first search to compute the minimum number of clicks from **every** article
to that ending.

The result is a tablebase in the chess sense: instead of “distance to mate”, it stores
“distance to the target article”. One byte per article. No heuristic, no sampling,
no query server. The same static site serves both wikis, with an **EN / PL** switch
and a **Languages** view that compares graph statistics and per-concept mean
distances side by side.

**Scope:** this release covers namespace-0 articles in English and Polish
Wikipedia. Other language editions and other MediaWiki projects are not included;
each would need its own dump, graph build and table set. Both wikis share the same
on-demand queue, with one worker per graph and separate indexes.

| | English | Polish |
|---|---:|---:|
| Articles (namespace-0, non-redirect) | **7,272,843** | **1,716,349** |
| Unique directed links | **717,825,622** | **105,509,472** |
| Precomputed endings | **10,029** | **9,391** |
| Compressed tables | **12.47 GB** | **2.76 GB** |
| Uncompressed distance arrays | **72.94 GB** | **16.12 GB** |
| Mean distance | **3.053** clicks | **3.189** clicks |
| Maximum observed distance | **6** clicks | **9** clicks |
| Reachable / unreachable articles | **7,270,652 / 2,191** | **1,715,699 / 650** |
| Graph build | **803.4 s** on 8 threads | **68.7 s** on 8 threads |

## What it can answer

For any article `A` and precomputed ending `E`:

- What is the exact minimum number of clicks from `A` to `E`?
- Which articles are exactly `0`, `1`, `2`, … clicks from `E`?
- What is a shortest path from `A` to `E`?
- Which first click from `A` is optimal (or how far is each out-link from `E`)?
- Pick a random start at least `k` clicks from `E`.
- Verify the tablebase's BFS optimality conditions.

The browser probe does all of this client-side. It fetches one table (0.3 MB for
a typical Polish ending, 1.2 MB for English), decompresses it with zstd in a Web
Worker, reconstructs the path from the forward graph, and renders the full
distance histogram. The main thread stays responsive while the table is decoded.

## Snapshots

| | English | Polish |
|---|---|---|
| Dump | **2026-12-01** | **2026-12-01** |
| Source | `https://dumps.wikimedia.org/enwiki/20261201/` | `https://dumps.wikimedia.org/plwiki/20261201/` |
| Files | `page`, `redirect`, `linktarget`, `pagelinks` (SQL, gzip) | same |
| Checksums | MD5, from `enwiki-20261201-md5sums.txt`; verified | MD5, from `plwiki-20261201-md5sums.txt`; verified |
| Graph | namespace-0 articles, redirects resolved, duplicate/self/red links removed | same |

The exact dump filenames, sizes and MD5s are recorded in
[`dumps/SNAPSHOT`](dumps/SNAPSHOT) and [`dumps-pl/SNAPSHOT`](dumps-pl/SNAPSHOT).
Raw dumps, graph binaries and `.wtd` tables are excluded from git because they are
large and regenerable; the prebuilt copies live on Hugging Face.

## Quick start with prebuilt data

Requires Python 3.9+ and `libzstd` (already present on most Linux systems). The Python
reader has no third-party Python dependencies.

```sh
git clone https://github.com/micpilar/wikipedia-speedrun-tablebases
cd wikipedia-speedrun-tablebases

# full dataset (~24 GB) into an ignored folder
hf download micpilar/wikipedia-speedrun-tablebases \
  --repo-type dataset --local-dir wtb-data

python3 scripts/tablebase.py --graph wtb-data/graph --endings wtb-data/endings \
        --end Moon --start Pizza
# path from Pizza to Moon: 3 clicks
#   0  Pizza
#   1  Bicerin
#   2  List of sovereign states
#   3  Moon

# Polish release
python3 scripts/tablebase.py --graph wtb-data/pl/graph \
        --endings wtb-data/pl/endings-20261201 --end Perm --start Polska
# path from Polska to Perm: 2 clicks
#   0  Polska
#   1  Góry Stołowe
#   2  Perm
```

To fetch just the English graph and one ending (about 6.3 GB), use
`--include "graph/*" "endings/c5/4615877.*"`. The Polish graph and one table are
about 0.9 GB: `--include "pl/graph/*" "pl/endings-20261201/e3/1151459.*"`.

If you built the data in this repository (see below), the paths are simply
`--graph graph --endings endings`. The C++ tools default to those directories.

## Build from the dumps

Dependencies: a C++20 compiler, GNU Make, zlib, zstd, OpenMP, `curl`, `python3`.
On Debian/Ubuntu: `sudo apt install build-essential zlib1g-dev libzstd-dev curl python3`.

```sh
make -j"$(nproc)"

# 1. Download and MD5-verify the 2026-12-01 dumps (~11 GB).
WIKI_DATE=20261201 scripts/download.sh

# 2. Build graph/*.bin from the dumps.
scripts/build_graph.sh

# 3. Generate the default ending sets (resumable, parallel).
scripts/generate.sh endings/vital3.txt
scripts/generate.sh endings/vital4.txt

# 4. Rebuild the manifest.
./wtb index --graph graph --endings endings --out index/endings.tsv

# 5. Optional: compact distance diffs against an earlier snapshot.
./wtb diff --old-graph archive/2026-11-01/graph \
           --old-endings archive/2026-11-01/endings \
           --new-graph graph --new-endings endings \
           --out diffs --threads 8
python3 scripts/make_site_data.py --only compare --diffs diffs
```

### Polish release

The Polish pipeline uses the same C++ tools and a checked-in ending set:

```sh
# 1. Download and MD5-verify the 2026-12-01 plwiki dumps (~1.0 GB).
scripts/download_pl.sh

# 2. Build pl/graph, 9,391 tables, browser shards and the EN↔PL concept file.
WIKI=plwiki LANG=pl WIKI_NAME="Polish Wikipedia" \
  WIKI_URL=https://pl.wikipedia.org/wiki/ scripts/build_wiki.sh
```

`endings/vital_pl.txt` is the Polish equivalent of the English Level 3 + Level 4
vital-article set (9,404 source lines, 9,391 unique articles after redirect
resolution; `Perm (okres)` is canonicalized to `Perm`). The EN↔PL mapping lives in
`endings/vital_pl_map.tsv` and drives the Languages view. `scripts/build_wiki.sh`
is resumable: existing `.wtd` files are skipped, and the manifest is written last.
Publish the versioned directories and then the stable `pl/manifest.json` with
`scripts/publish_wiki.sh` (`--all` also uploads `pl/graph`; `--dry-run` prints the
file counts and sizes without uploading). The same script updates the shared
multi-wiki app and both Hugging Face cards; `--no-app` skips those small uploads.
The browser site only needs the tables and shards; `--all` also publishes
`pl/graph` for the Python and C++ tools.

For a monthly refresh that keeps the previous snapshot available for comparison:

```sh
scripts/wait_for_dump.sh 20261201          # waits for md5sums.txt, then downloads
scripts/rebuild_snapshot.sh 20261201 2026-11-01
```

The rebuild script works in temporary `graph-<date>` / `endings-<date>` folders,
checks that the new set has one table for every old ending, moves the previous
snapshot to `archive/<old-date>/`, promotes the new one, runs `wtb diff`, and
regenerates `site_data/`.  It is resumable until the archive step; if it stops
earlier, rerun it.

The checked-in ending lists are already resolved from Wikipedia's
[Level 3](https://en.wikipedia.org/wiki/Wikipedia:Vital_articles/Level/3) and
[Level 4](https://en.wikipedia.org/wiki/Wikipedia:Vital_articles/Level/4) lists.
`scripts/generate.sh` skips existing `.wtd` files, so an interrupted run resumes
where it stopped. Use `--force` to regenerate.

Any other article can be an ending:

```sh
printf 'Wheat\nMoon\nMy Favorite Article\n' > endings/custom.txt
scripts/generate.sh endings/custom.txt
```

## Query tools

### C++ CLI

```sh
./wtb probe --graph graph --endings endings --end "Wheat" --counts
./wtb probe --graph graph --endings endings --end "Wheat" --start "Bread"
./wtb probe --graph graph --endings endings --end "Wheat" --layer 1 --limit 20
./wtb probe --graph graph --endings endings --end "Wheat" --random-start --min-dist 3
./wtb probe --graph graph --endings endings --end "Wheat" --check

./wtb path  --graph graph --start "Pizza" --end "Moon"

./wtb links --graph graph --endings endings --title "Pizza" --end "Moon"
```

`--layer 0` is the ending itself; `--layer 1` is every article that links directly
to it; `--layer 255` is the set of articles that cannot reach it. `--check` verifies
the stored layer counts and the BFS condition over every edge.

`wtb path` needs no tablebase: it runs a bidirectional BFS from both endpoints,
so it answers any pair directly.  The snapshot tables still use a reverse BFS
because one pass fills all 7.27M English starts for an ending; see
[`docs/ALGORITHM.md`](docs/ALGORITHM.md#why-reverse-bfs-instead-of-a-bidirectional-search).

### Python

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

CLI recipes:

```sh
python3 scripts/tablebase.py --end Wheat --counts
python3 scripts/tablebase.py --end Wheat --start Bread
python3 scripts/tablebase.py --end Wheat --layer 2 --limit 50
python3 scripts/tablebase.py --end Wheat --export layers/wheat
```

`--export` writes one `layer-NNN.tsv.gz` per non-empty layer with columns
`node`, `page_id`, `title`. Layer 255 is the unreachable set.

## Web probe

The site in [`web/`](web/) (published to [`docs/`](docs/) for GitHub Pages) is a
static, dependency-free browser application:

- resolves most start titles from the local title index, falling back to the
  Wikipedia API and 1,024 title-sorted page-id buckets for redirects or new pages;
- fetches and decompresses the ending's `.wtd` with `fzstd` in a Web Worker;
- reconstructs a shortest path from 8,192 delta-coded forward-link chunks;
- downloads 1,024 title chunks and 1,024 page-id buckets, so a probe fetches tens
  of kilobytes instead of hundreds;
- browses any distance layer and renders the histogram;
- generates random starts from the articles that were actually analyzed;
- launches random ending-to-ending or article-to-article runs from the probe page;
  article-to-article runs follow EN↔PL interlanguage links, with an on-demand
  table when the ending has not been precomputed in one or both wikis (including
  a dedicated “no table in EN or PL” random mode);
- compares every English ending with the previous dump and lists the biggest jumps;
- switches between the English and Polish tablebases with the **EN / PL** control
  (`?wiki=pl`), and compares both wikis in the **Languages** view (graph statistics
  plus 9,403 matched concepts and their mean click distances);
- supports shareable hash URLs such as
  `#/probe?start=Pizza&end=Moon&seed=1` and
  `?wiki=pl#/probe?start=Polska&end=Perm`;
- offers on-demand tables for any other article in **either wiki** (see below);
  the probe asks both by default and the **Probe in** control narrows it;
- places the English and Polish result cards side by side on wide screens, so
  distances, paths and layer charts can be compared directly;
- resolves manual EN↔PL searches through Wikipedia interlanguage links, keeps
  both results side by side, and shows a request action or clear status for any
  selected wiki without a precomputed table instead of dropping it.

There is no probe backend. All distance and path queries happen on the client. The
data shards are served from the Hugging Face dataset with CORS enabled.

### Mobile performance

Measured with Playwright Chromium emulating an iPhone 13 on Fast 3G
(1.6 Mbps down, 150 ms latency) with 4× CPU throttling:

| Step | Before | After |
|---|---:|---:|
| Shell ready (`window.__wsReady`) | ~5.0 s | **3.1–3.6 s** |
| `Bicerin` → `United States` probe | ~30.5 s | **~14.9 s** |
| Longest main-thread task during the probe | ~1.4 s | **< 0.4 s** |

The first screen now renders from the compact 279 KB ending index before the
optional on-demand index or comparison data load. Probe tables are decoded in a
Web Worker, so the former 1.4 s zstd freeze is gone. Smaller title and forward
shards cut the rest of the probe payload; the 1.2 MB distance table is now the
dominant download. The ending index is 279 KB instead of 494 KB because full
256-way layer counts stay in the `.wtd` headers and the browser keeps only the
fields it renders.

To reproduce locally:

```sh
python3 -m http.server 8000
# open http://localhost:8000/web/?data=http%3A%2F%2Flocalhost%3A8000%2Fsite_data
```

Use the browser's device emulation (iPhone 13, Fast 3G, 4× CPU), then read
`performance.now()` when `window.__wsReady` becomes true and open a shared probe
URL such as `#/probe?start=Bicerin&end=United%20States`. Long tasks can be
recorded with a `PerformanceObserver` for `longtask`.

### On-demand endings

The 10,029 English and 9,391 Polish precomputed endings cover the vital-article
lists, but either graph can answer any namespace-0 article. When a requested
ending has no table, the site offers a pre-filled GitHub issue with a `Wiki: en`
or `Wiki: pl` line. When both selected wikis need a table, **Request both
tables** opens one issue containing a separate `Wiki:` / `Ending:` / `Start:` /
`Request ID:` block for each wiki. **Anyone with a GitHub account can submit
one**; requests are serialized and limited to one per 10 seconds per author
across both wikis (and at most three open requests). The issue title stays
`[ending] Title`, so the Actions trigger is the same for both.

The fast path is a worker on the machine that already has `graph/`, `pl/graph/`
and `wtb`. Two systemd units run side by side:

1. the wiki's worker claims its work item — single-wiki issues use
   `ondemand-processing`, while combined issues use per-wiki claim labels so the
   English and Polish workers can compute in parallel — and resolves the title
   against that snapshot;
2. it runs the same reverse BFS used for the snapshot (about 4–8 s English, about 1 s Polish);
3. it uploads the `.wtd` and its JSON metadata to `ondemand/` or `pl/ondemand/` on Hugging Face;
4. it merges the new entry into that wiki's `index.json`;
5. it comments the live probe URL and records its per-wiki outcome. A
   single-wiki issue closes immediately; a combined issue closes once every
   requested wiki has finished, with `ondemand-done` or `ondemand-failed` and
   per-wiki labels recording each part.

A typical local round trip is **8–15 seconds** in English and **4–10 seconds** in
Polish, mostly upload time. Each worker publishes its own heartbeat
(`ONDEMAND_WORKER`, `ONDEMAND_WORKER_PL`). If a heartbeat is older than three
minutes, the matrixed [`ondemand`](.github/workflows/ondemand.yml) workflow takes
over on GitHub Actions for that wiki; a combined issue triggers both wiki jobs,
and scheduled runs count it for both wikis. The fallback restores a
**reverse-only** graph cache keyed by wiki (3.5 GB English) and a cached `wtb`
binary, downloads the graph with parallel range requests on a cache miss, and
drains the queue.

The workers are systemd user services with a small control script:

```sh
./ondemand install     # write both units under ~/.config/systemd/user/
./ondemand enable      # start both now and at login
./ondemand status      # services, both heartbeats, and the queue
./ondemand logs        # follow both journals
./ondemand stop        # stop both and mark both heartbeats offline
```

`./ondemand --help` lists the rest. Linger is enabled for this account, so the
workers keep running while the user is logged out as long as the machine is on.
Stop both before replacing either graph during a snapshot rebuild.

The browser polls `ondemand/index.json` and `pl/ondemand/index.json`, then
fetches a new table exactly like a precomputed ending. No article text or links
are stored in the repository; only derived tables and metadata reach Hugging
Face. See
[`docs/ONDEMAND.md`](docs/ONDEMAND.md) for the queue protocol and fallback
details.

For local development:

```sh
python3 -m http.server 8000
# open http://localhost:8000/web/
# (local mode reads ./site_data and ./endings automatically)

# Polish local mode reads ./pl/site_data and ./pl/endings
# open http://localhost:8000/web/?wiki=pl#/probe
```

Regenerate the browser shards with:

```sh
python3 scripts/make_site_data.py
```

The Polish shards are produced by `scripts/build_wiki.sh`, which passes the
`pl/site-20261201` and `pl/endings-20261201` paths to `make_site_data.py`.

`scripts/rebuild_snapshot.sh` passes `--data-path site-<date>`,
`--endings-path endings-<date>` and `--diffs-path diffs-<date>` so the manifest
advertises versioned dataset directories. Publish those directories first, then
replace `site/manifest.json`; the previous release stays live during the upload
and remains available for rollback:

```sh
scripts/publish_release.sh --all   # data dirs, index, app, cards, manifest last
scripts/publish_release.sh         # app/cards/manifest only, for a release already uploaded
scripts/publish_release.sh --verify
```

`publish_release.sh` is idempotent: `hf upload` hashes remote files and transfers
only what changed, and the stable manifest is always written last.

For a UI, worker or documentation change that does not touch the data, use the
app-only publisher:

```sh
scripts/publish_app.sh --dry-run    # sizes and plan, no network
scripts/publish_app.sh              # docs commit/push, Space, cards, live checks
scripts/publish_app.sh --verify-only  # re-check both live copies later
```

`publish_app.sh` syncs `web/` to `docs/`, uploads the same ~0.5 MB of app assets
to the Space mirror, refreshes both cards, and verifies that the Pages and Space
copies expose the dual-wiki probe. It never uploads distance tables, shards or
graph data.

The small `web/shared-pairs.json.gz` pool behind the Article → article random
run follows Wikipedia's interlanguage links (EN `Anthrax` ↔ PL `Wąglik`) and is
built from the Polish `langlinks` dump plus both snapshots.  Download the dump
locally once, then rerun the join when either snapshot changes:

```sh
scripts/download_langlinks.sh        # ~270 MB; never uploaded
python3 scripts/make_shared_pool.py
```

## Data format

```
graph/
  titles.bin        article titles by node id
  all_titles.bin    every namespace-0 title -> final article (redirects resolved)
  pageids.bin       Wikipedia page id by node id
  forward.bin       CSR out-links
  reverse.bin       CSR in-links
  meta.txt          build statistics

endings/<shard>/<node>.wtd
  one uint8 per article: exact clicks to the ending, 255 = unreachable
  zstd-compressed payload; header carries layer counts and metadata

endings/<shard>/<node>.json
  per-ending metadata (title, layer sizes, BFS time, file size)

index/endings.tsv   one row per table
index/metadata.jsonl
index/summary.json

diffs/<shard>/<node>.wdx
  one byte per *new* article: 0 = unchanged, 1..99 = old distance,
  100+d = became unreachable (old distance d), 254 = new article,
  255 = became reachable
diffs/<shard>/<node>.json
  per-ending diff statistics (faster, slower, added, removed, histogram)
diffs/summary.json
  graph-level counts for the pair of snapshots

pl/
  graph/             same binary layout as the English graph
  endings-20261201/  Polish .wtd tables and per-ending JSON
  site-20261201/     manifest, endings index, concepts.json.gz, browser shards
  manifest.json      stable pointer to the versioned Polish directories
```

The English and Polish trees are independent; the stable `pl/manifest.json` is
uploaded last and names `pl/site-20261201`, `pl/endings-20261201` and
`pl/diffs-20261201` (the last is not published while Polish has a single
snapshot). Node ids are assigned in title order, so layer listings come out alphabetically.
See [`docs/FORMAT.md`](docs/FORMAT.md) for the byte-level `.wtd` and graph layouts.

## Snapshot comparison

Snapshots are matched by stable Wikipedia **page id**, not by node id: nodes are
sorted by title, so a new article can shift every later number. For each ending,
`wtb diff` writes a compact `.wdx` array aligned to the new snapshot. One byte per
article encodes the old distance, "new article", or a reachability change (see
[`docs/FORMAT.md`](docs/FORMAT.md)). The browser Compare view fetches the summary
and one `.wdx` on demand; it never needs the previous 12.5 GB of tables.

The Compare view is **English-only** for now. Polish has one published snapshot,
so the site hides the Compare navigation and diff-only controls under `?wiki=pl`;
the **Languages** view is the cross-wiki comparison for this release.

The compact encoding exists because article distances are tiny. A full old table
would cost another ~1.2 MB per ending; a diff is usually a few kilobytes because
most distances do not change between monthly dumps. For 2026-11-01 → 2026-12-01,
7,256,359 articles matched by page id, 16,484 were added, 4,339 were removed,
and 200,544,327 article-ending distances changed (110,238,830 closer,
90,305,497 farther; mean shift −0.0003 clicks).

Regenerate the comparison summary and the manifest fields:

```sh
python3 scripts/make_site_data.py --only compare --diffs diffs
```

`--old-manifest archive/2026-11-01/site_data/manifest.json` supplies the previous
snapshot label and mean distance. The manifest gains `previous_snapshot`,
`compare`, and `diffs_base`; the site adds a Compare view, a delta column in the
endings table, and a per-probe comparison card.

## Random article generator

`scripts/random_article.py` samples only articles that exist in the graph. By
default it also excludes the shared unreachable core, so every printed article has
a finite distance to every precomputed ending:

```sh
python3 scripts/random_article.py --count 5 --seed 42
python3 scripts/random_article.py --end Moon --min-dist 4 --json
```

The website's Random view uses the same rule: it samples from
`site_data/unreachable.json.gz`'s complement, so it can never hand out a page that
the pipeline did not analyze. The unreachable list is published with the site
shards because it is graph metadata, not a distance table.

## Measured results

Snapshot: **2026-12-01** (all four dumps MD5-verified).

### Graph

| Metric | Value |
|---|---:|
| Namespace-0 pages | 19,399,458 |
| Articles (non-redirect nodes) | 7,272,843 |
| Redirect rows resolved to articles | 12,522,297 |
| Raw kept links | 735,804,358 |
| Unique links after dedup | 717,825,622 |
| Max out-degree | 11,172 |
| Max in-degree | 1,679,497 (`ISBN`) |
| Articles with no inlinks | 282,112 |
| Isolated articles | 1,211 |
| Average out-degree | 98.70 |
| Graph build time | 803.4 s (8 threads) |

The largest in-link targets are citation and taxonomy template targets: `ISBN`
(1,679,497), `Geographic coordinate system` (1,252,361), `Digital object identifier`
(742,143), `Wayback Machine` (683,281), `ISSN` (535,507). They are real clickable
links in rendered pages, but generated by templates rather than prose.

### Tables

| Metric | Value |
|---|---:|
| Endings | 10,029 |
| Level 3 tables | 1,003 (1.23 GB) |
| Final database | 10,029 tables, 12.47 GB compressed, 72.94 GB uncompressed |
| Mean compressed table | 1.24 MB |
| Compression ratio | 5.85 : 1 |
| Table max-distance histogram | 4: 2 · 5: 7,356 · 6: 2,671 |
| Mean distance over endings | 3.053 |
| Reachable / unreachable | 7,270,652 / 2,191 |
| Per-table BFS time | mean 7.17 s, median 7.15 s, range 4.46–10.05 s |
| Deepest observed endings | `Irregular galaxy`, `Lenticular galaxy`, `Alstroemeria`, `Symmetry in mathematics`, `Cauchy's integral formula`, `Walker circulation` |

Generation is parallel across 6 threads. Level 3 took 19 min 29 s for 1,003
tables; Level 4 took 3 h 0 min and wrote 9,026 new tables (1,001 were reused),
about 0.83 new tables/s.

Generation only walks reverse edges, so `wtb gen` no longer maps `forward.bin`.
On this laptop a single `Sourdough` table took **3.9 s** of BFS with the
reverse-only graph, versus **7.5 s** when `forward.bin` was also mapped. The
Actions fallback uses the same reverse-only layout: 3.5 GB of graph files
instead of 6.2 GB.

Every ending has the same reachable core: all 10,029 tables mark exactly
7,270,652 articles reachable and 2,191 unreachable. The distances differ; the
reachable set does not. That is a property of this snapshot's giant component, not
a generation bug.

The source lists contain 1,004 Level 3 titles and 10,027 Level 4 titles. Nine source
spellings resolve to a differently spelled article (for example
`International organizations` → `International organization`); one Level 3 title
(`Geographical regions`) does not resolve in this snapshot. The final union has
10,029 distinct endings: 10,021 verbatim Level 4 titles, six canonical Level 4
targets, and two canonical Level 3 targets not already present in Level 4.

### Polish

Snapshot: plwiki **2026-12-01** (all four dumps MD5-verified).

| Metric | Value |
|---|---:|
| Namespace-0 pages | 2,319,109 |
| Articles (non-redirect nodes) | 1,716,349 |
| Raw kept links | 105,724,233 |
| Unique links after dedup | 105,509,472 |
| Max out-degree | 4,062 |
| Max in-degree | 630,143 |
| Articles with no inlinks | 115,658 |
| Isolated articles | 504 |
| Graph build time | 68.7 s (8 threads) |

| Metric | Value |
|---|---:|
| Endings | 9,391 |
| Final database | 2.76 GB compressed, 16.12 GB uncompressed |
| Mean compressed table | 0.294 MB |
| Compression ratio | 5.84 : 1 |
| Table max-distance histogram | 0: 5 · 5: 107 · 6: 6,921 · 7: 2,325 · 8: 31 · 9: 2 |
| Mean distance over endings | 3.189 |
| Reachable / unreachable | 1,715,699 / 650 |
| Per-table BFS time | about 1.0 s mean |

Five endings have no inlinks in this snapshot (`Grupy i gromady galaktyk`,
`Klasyczna metoda najmniejszych kwadratów`, `Podaż i popyt`, `Poemat epicki`,
`Twierdzenie Euklidesa`), so their own tables reach only the ending itself.
The graph-wide reachable set is still 1,715,699 articles; the manifest uses the
minimum unreachable count (650) rather than averaging per-table reach. Random
runs exclude those five destinations because no other article can reach them.

The Polish set is the 9,404-line vital-equivalent list in
`endings/vital_pl.txt`; redirect resolution leaves 9,391 unique graph articles.
`endings/vital_pl_map.tsv` has 9,403 English↔Polish concept rows (12 Polish
articles are shared by more than one concept), and `concepts.json.gz` matches all
9,403. Across the matched concepts the mean distance is +0.139 clicks longer in
Polish.

## Validation

- `scripts/verify_files.py` can decompress every table and check its header, payload
  size, target, max distance and layer counts. A 200-table integrity sample passed.
- `scripts/check_tables.sh` runs the full BFS optimality check (`wtb probe --check`)
  on a random sample of endings.
- `scripts/validate.py` replays shortest paths against the live Wikipedia API,
  skipping pages edited after the snapshot. A 20-ending check passed; for example,
  `Gastroenteritis` matched 449/449 live namespace-0 links.
- The web probe was tested against the live Hugging Face dataset in Chromium:
  distance, path, layers, share URLs, unreachable starts and unknown endings.

These checks catch redirect-resolution mistakes, title-normalization bugs and stale
or missing edges. A full dump-vs-API comparison is intentionally not part of the
pipeline because the API is rate-limited and live pages drift.

## Caveats

- **Links are from `pagelinks`.** This includes template, infobox, navbox and
  citation links. Speedrun house rules differ; a stricter body-only graph can be
  built by filtering link provenance.
- **Redirects count as one click.** A link to a redirect is resolved to its final
  article, matching browser behavior.
- **The graph is a snapshot.** Articles edited after 2026-12-01 may differ today.
- **`255` means unreachable in this snapshot**, not impossible forever.
- **Not every possible ending is precomputed.** A full all-pairs matrix is
  quadratic. `wtb gen` adds any other ending in seconds; the site's on-demand
  workflow runs the same command for either wiki and publishes the result.

More in [`docs/FAQ.md`](docs/FAQ.md), [`docs/ALGORITHM.md`](docs/ALGORITHM.md) and
[`docs/USAGE.md`](docs/USAGE.md).

## Repository layout

```
src/                 C++20 graph builder, BFS generator, probe and index tools
scripts/             download, build, generate, validate, Python reader, site data
scripts/download_pl.sh  verified plwiki dump downloader
scripts/build_wiki.sh   full Polish pipeline (graph, endings, shards, concepts)
scripts/make_concepts.py EN↔PL per-concept mean-distance file
scripts/make_shared_pool.py semantic EN↔PL random-pair pool
scripts/publish_wiki.sh idempotent Polish publisher; manifest last
scripts/publish_app.sh app-only Pages/Space publisher (no data)
scripts/ondemand_*   queue, worker, publisher, and request parser
ondemand             control script for the local systemd worker
endings/             vital-article lists, EN↔PL map and resolution notes
graph/               generated English graph binaries (ignored)
index/               finalized English ending manifest and metadata
docs/                format/algorithm/usage docs + published static site
web/                 source for the browser probe (both wikis)
site_data/           generated English browser shards (ignored)
dumps-pl/            verified Polish dumps (ignored)
pl/                  Polish graph, tables, shards and stable manifest (ignored)
cards/               Hugging Face dataset and Space cards
diffs/               compact English cross-snapshot distance diffs (ignored)
archive/             previous graph/tables kept locally (ignored)
```

## License and attribution

- **Code:** MIT. See [`LICENSE`](LICENSE).
- **Data:** derived from English Wikipedia, distributed under
  [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). See
  [`LICENSE-DATA`](LICENSE-DATA). Wikipedia is a trademark of the Wikimedia
  Foundation; this project is not affiliated with or endorsed by it.
- **Attribution:** built by **DeepSeek V4.1 Flash** running in **OpenCode**, from a
  specification and review by [@micpilar](https://github.com/micpilar).
- Chess tablebases were format inspiration only; no chess code is used.

```bibtex
@misc{wikipedia_speedrun_tablebases_2026,
  title  = {Wikipedia Speedrun Tablebases: exact click distances for English and Polish Wikipedia},
  author = {micpilar},
  year   = {2026},
  note   = {English and Polish Wikipedia 2026-12-01 dumps; built with DeepSeek V4.1 Flash in OpenCode},
  url    = {https://github.com/micpilar/wikipedia-speedrun-tablebases}
}
```
