# Wikipedia Speedrun Tablebases

Precomputed **distance-to-ending** tables for the Wikipedia speedrun game.

In a speedrun you are given a start article and an ending article and may only
move by clicking links inside articles.  This repository builds the English
Wikipedia link graph from the official Wikimedia SQL dumps and, for every
chosen ending, computes the minimum number of clicks from **every** article to
that ending.  The result is a tablebase in the same spirit as a chess endgame
tablebase: instead of "distance to mate", it stores "distance to the target
article".

For an ending `E`, the tablebase answers immediately:

- How many clicks is article `A` from `E`?
- Which articles are exactly 1, 2, 3, ... clicks from `E`?
- What is a shortest path from `A` to `E`?
- Pick a random start that is at least `k` clicks away from `E`.
- Verify that the table is internally consistent.

## Snapshot

| | |
|---|---|
| Dump | English Wikipedia, **2026-11-01** |
| Source | `https://dumps.wikimedia.org/enwiki/latest/` |
| Files | `page`, `redirect`, `linktarget`, `pagelinks` (SQL, gzip) |
| Checksums | MD5, from `enwiki-latest-md5sums.txt`; all verified |
| Graph | namespace-0 articles, redirects resolved, duplicate/self links removed |

The graph and tables are reproducible from the dumps with the scripts in
`scripts/`.  Raw dumps, graph binaries and generated `.wtd` files are excluded
from git because they are large and regenerable; the code, ending lists,
formats and measured statistics are tracked.

## Quick start

```sh
make -j"$(nproc)"

# 1. Download and MD5-verify the dumps (~11 GB).
scripts/download.sh

# 2. Build graph/*.bin from the dumps.
scripts/build_graph.sh

# 3. Fetch the default ending lists (Wikipedia:Vital articles).
python3 scripts/fetch_endings.py --level 3 --out endings/vital3.txt
python3 scripts/fetch_endings.py --level 4 --out endings/vital4.txt

# 4. Generate tables (resumable).  Start with the ~1,000 level-3 endings.
scripts/generate.sh endings/vital3.txt

# 5. Query.
./wtb probe --end "Wheat" --counts
./wtb probe --end "Wheat" --start "Bread"
./wtb probe --end "Wheat" --layer 1 --limit 20
./wtb probe --end "Wheat" --random-start --min-dist 3
./wtb probe --end "Wheat" --check
```

## What is stored

```
graph/
  titles.bin        article titles by node id
  all_titles.bin    every namespace-0 title -> final article (redirects resolved)
  pageids.bin       Wikipedia page id by node id
  forward.bin       CSR out-links
  reverse.bin       CSR in-links
  meta.txt          build statistics

endings/<shard>/<node>.wtd
  one uint8 per article: minimum clicks to the ending, 255 = unreachable
  zstd-compressed payload; header carries layer counts and metadata

endings/<shard>/<node>.json
  per-ending metadata (title, layer sizes, BFS time, file size)

index/endings.tsv
  manifest of all generated tables
```

A `.wtd` file for an ending is ~7 MB uncompressed and typically ~1 MB
compressed, so a full 10,000-ending database is on the order of 10 GB.

See [docs/FORMAT.md](docs/FORMAT.md) for the byte-level format,
[docs/USAGE.md](docs/USAGE.md) for more query/export recipes, and
[docs/FAQ.md](docs/FAQ.md) for common questions.

## Python access

`scripts/tablebase.py` reads the graph and `.wtd` files directly, with no
third-party packages (it loads libzstd through `ctypes`):

```python
import sys
sys.path.insert(0, "scripts")
from tablebase import Graph, Tablebase

g = Graph("graph")
tb = Tablebase(g, "endings", "Wheat")

tb.distance("Bread")                       # 1
[g.title(u) for u in tb.layer(1)][:5]      # first five articles one click away
[g.title(u) for u in tb.path("Bread")]     # ['Bread', 'Wheat']
```

The same reader has a CLI:

```sh
python3 scripts/tablebase.py --end Wheat --counts
python3 scripts/tablebase.py --end Wheat --start Bread
python3 scripts/tablebase.py --end Wheat --layer 2 --limit 50
python3 scripts/tablebase.py --end Wheat --export layers/wheat
```

`--export` writes one `layer-NNN.tsv.gz` per non-empty layer, with columns
`node`, `page_id`, `title` — the actual "1 click", "2 clicks", ... lists.
Layer 255 is the set of articles that cannot reach the ending.

## How the graph is built

The four dumps are streamed once each; no wikitext parsing is required.

1. `page` gives namespace-0 page ids, titles and redirect flags.
2. `redirect` maps redirect pages to their targets.
3. `linktarget` maps the integer target ids used by `pagelinks` to titles.
4. `pagelinks` gives `(source page, target id)` pairs.

For every link, the target is resolved through redirect chains to its final
namespace-0 article.  Links to other namespaces, red links, duplicate links and
self-links are dropped.  The resulting directed graph is stored in compressed
sparse row form in both directions.

Node ids are assigned in title order, so layer listings and manifests come out
alphabetically.  Titles are normalized from MediaWiki's database underscores to
spaces.

### Why reverse BFS

A tablebase for ending `E` is the result of one breadth-first search from `E`
over the **reverse** graph.  The first time a node is reached is its minimum
number of clicks to `E`.  Because the graph is unweighted, BFS is exact.

Each BFS touches every edge once; the searches for different endings are
independent and are run in parallel.  Existing `.wtd` files are skipped, so
generation can be stopped and resumed at any time.

## Ending sets

Two default sets come from Wikipedia's curated vital-article lists:

- `endings/vital3.txt` — Level 3, about 1,000 core articles.
- `endings/vital4.txt` — Level 4, about 10,000 articles (the set used by
  several speedrun sites for "easy" or daily prompts).

Any article can be an ending.  Put one title per line in a file and run:

```sh
./wtb gen --graph graph --endings my_endings.txt --out endings --threads 8
```

The generator resolves redirects, skips duplicates and unknown titles, and
writes tables atomically.

## Commands

### `wtb build`

```sh
./wtb build --dumps dumps --out graph --threads 8 --date 20261101
```

Streams the dumps, builds the graph and writes `graph/meta.txt` plus the top
in-link statistics.

### `wtb gen`

```sh
./wtb gen --graph graph --endings endings/vital3.txt --out endings \
          --threads 8 --date 20261101 [--limit N] [--start N] [--force]
```

`--limit` and `--start` operate on the resolved, de-duplicated ending list.
`--force` regenerates existing files.  `--level` selects the zstd compression
level (default 3).

### `wtb probe`

```sh
./wtb probe --end TITLE [--counts] [--layer N] [--limit N] [--tsv]
./wtb probe --end TITLE --start TITLE
./wtb probe --end TITLE --random-start [--min-dist N]
./wtb probe --end TITLE --check
```

`--layer 0` is the ending itself, `--layer 1` the articles that link directly
to it, and so on.  `--layer 255` lists articles that cannot reach the ending.
`--limit 0` means no limit.  `--check` verifies the stored layer counts and the
BFS optimality conditions over the whole graph.

### `wtb links`

```sh
./wtb links --title TITLE [--end TITLE] [--tsv]
```

Lists the direct out-links of an article.  With `--end`, each link is annotated
with its distance to that ending; this is handy for seeing which first move is
best.

### `wtb index`

Rebuilds `index/endings.tsv` and `index/summary.json` by scanning `.wtd`
headers.

## Validation

`scripts/validate.py` spot-checks generated tables against the live Wikipedia
API:

- shortest paths are reconstructed from the tablebase and every edge is
  checked against `action=query&prop=links`;
- a sample of articles compares our out-link set with the API's namespace-0
  link set.

This catches redirect-resolution mistakes, title-normalization bugs and stale
or missing edges.  Pages whose last revision is after the dump date are
skipped: their live links may legitimately differ from the snapshot, so
comparing them would produce false failures.  A full dump-vs-API comparison is
intentionally not part of the script because the API is rate-limited.

For offline checks, `scripts/check_tables.sh` runs the full BFS optimality
check (`wtb probe --check`) on a random sample of endings, and
`scripts/verify_files.py` decompresses each table and verifies its header,
payload size, target distance and layer counts.

## Caveats

- **Links are from `pagelinks`.**  This is the parsed wikitext link table.  It
  includes links that appear in templates, navigation boxes and references, and
  excludes links that only exist in the rendered page's JavaScript or are
  added by gadgets.  Speedrun house rules differ on references/navboxes; the
  tablebase is the "all internal links" variant.  A stricter variant can be
  built by filtering the graph.
- **Redirects count as one click.**  If article `A` links to redirect `R` and
  `R` points to `E`, the edge is stored as `A -> E`, which matches what the
  browser does.
- **The graph is a snapshot.**  Articles and links change; this database is
  exactly the 2026-11-01 dump.
- **Not every possible ending is precomputed.**  A full all-pairs distance
  matrix is quadratic and not storable.  The default sets cover the curated
  vital articles; `wtb gen` adds any other ending in seconds to minutes,
  depending on graph size and hardware.
- **Distance 255** means "no path found in this snapshot", not necessarily
  "impossible forever".  The graph is not strongly connected.

## Measured statistics

Snapshot: **2026-11-01** (MD5-verified).

| Metric | Value |
|---|---:|
| Namespace-0 pages | 19,359,520 |
| Articles (non-redirect nodes) | 7,260,698 |
| Redirects resolved | 12,492,090 |
| Raw kept links | 733,566,252 |
| Unique links after dedup | 715,660,733 |
| Max out-degree | 11,167 |
| Max in-degree | 1,675,107 (`ISBN`) |
| Articles with no inlinks | 282,265 |
| Isolated articles | 1,201 |
| Graph build time | 732.5 s (8 threads) |

### Generated sets

| Set | Endings | Size | Max distance histogram |
|---|---:|---:|---|
| Level 3 (`vital3.txt`) | 1,003 | 1.22 GB | 4: 1, 5: 971, 6: 31 |
| Level 4 (`vital4.txt`) | in progress | — | — |

The Level 3 list has 1,004 lines; one title ("Geographical regions") does not
resolve to an article in this snapshot and is skipped.  Each Level 3 table is
about 1.22 MB compressed (7.26 MB uncompressed), a compression ratio of roughly
6:1.  The 10 demo endings are a subset of Level 3.

Demo run (10 well-known endings, 8 workers): **13.5 s wall**, 1.18–1.40 MB
per compressed table, maximum distance 4–5.  The bitset-visited BFS scans all
715M reverse edges per ending; the effective throughput is about 0.6–0.9
endings/s, so Level 3 (1,003 endings) takes roughly 25 minutes and Level 4
(~10,000 endings) roughly 3–5 hours on this machine.

The largest in-link counts are citation/taxonomy template targets (`ISBN`,
`Geographic coordinate system`, `Digital object identifier`, `Wayback
Machine`, `Taxonomy (biology)`, ...).  They are real clickable links in the
rendered pages, but they are generated by templates rather than prose.  See
the caveat above; a body-only graph can be produced by filtering the link
source if a stricter ruleset is desired.

## License and data

The code in this repository is provided for research and personal use.  The
Wikipedia dumps and derived data are subject to Wikipedia's licensing
(CC BY-SA and GFDL for text; see the Wikimedia dump terms).  Chess tablebase
files are cited as format inspiration only; no chess code is used.
