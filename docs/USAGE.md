# Usage recipes

All commands run from the repository root and assume the graph and Level 3
tables have been generated:

```sh
WIKI_DATE=20261201 scripts/download.sh
scripts/build_graph.sh
scripts/generate.sh endings/vital3.txt
```

## How far is one article from another?

```sh
./wtb probe --end "Wheat" --start "Bread"
```

```
path from Bread to Wheat: 1 clicks
  0  Bread
  1  Wheat
```

`--start` also accepts redirects, so `--start "UK"` resolves to the
`United Kingdom` article.  If the start cannot reach the ending, the output is
`no path from ... to ...`.

## Query a pair without a tablebase

The command above needs a `.wtd` table for the ending.  `wtb path` does not: it
runs a bidirectional BFS from both articles and works for any pair.

```sh
./wtb path --graph graph --start "Pizza" --end "Moon"
```

```
path from Pizza to Moon: 3 clicks
  0  Pizza
  1  Abruzzese cuisine
  2  Campo Imperatore Near-Earth Object Survey
  3  Moon
bidirectional BFS: 942 forward + 8122 backward nodes, 40 ms
```

`--tsv` prints one line, `distance<TAB>article<TAB>...`, for scripting.  On
random pairs the search usually discovers a few thousand nodes; a full reverse
BFS for a tablebase discovers all 7.26M.  Use a table when you need many starts
for the same ending, and `wtb path` when you need one pair.

## What are the 1-click, 2-click, ... articles?

```sh
./wtb probe --end "Wheat" --counts
```

```
  0          1
  1       5189
  2    1605009
  3    5486705
  4     161583
  5         30
inf       2181
```

Layer 0 is the ending itself, layer 1 is every article with a direct link to
`Wheat`, layer 2 is every article that reaches it in exactly two clicks, and so
on.  `inf` is the set of articles with no path to the ending.

List a layer:

```sh
./wtb probe --end "Wheat" --layer 1
./wtb probe --end "Wheat" --layer 1 --limit 0          # no truncation
./wtb probe --end "Wheat" --layer 1 --tsv --out wheat-1.tsv
```

The TSV columns are `node`, `page_id`, `title`.  Articles are listed in title
order because node ids are title-sorted.

Export every layer as a separate gzipped TSV:

```sh
python3 scripts/tablebase.py --end "Wheat" --export layers/wheat
```

This writes `layer-000.tsv.gz` ... `layer-255.tsv.gz` (only non-empty layers),
with `node`, `page_id`, `title` on each line.

## Practice a random start

```sh
./wtb probe --end "Wheat" --random-start --min-dist 3
```

```
Delisha	distance=3
```

Then try to find the path yourself, and check it with `--start Delisha`.

## Generate analyzed random starts

The standalone generator samples only articles present in the graph, and by
default excludes the shared unreachable core:

```sh
python3 scripts/random_article.py --count 5 --seed 42
python3 scripts/random_article.py --end Moon --min-dist 4 --json
```

`--unreachable site_data/unreachable.json.gz` uses the published exclusion list;
`--allow-unreachable` samples every graph node instead.  The same list powers the
website's Random view, so a generated article is always one the pipeline
analyzed.

## Compare two snapshots

Generate the new snapshot into its own directories, keep the old one around, and
diff by page id:

```sh
./wtb diff --old-graph archive/2026-11-01/graph \
           --old-endings archive/2026-11-01/endings \
           --new-graph graph --new-endings endings \
           --out diffs --threads 8
```

This writes `diffs/<shard>/<node>.wdx` plus a JSON summary for every ending, and
`diffs/summary.json` for the graph pair.  `--limit N` is useful for a quick test;
`--force` rebuilds existing diffs.

Fold the JSON into the browser dataset:

```sh
python3 scripts/make_site_data.py --only compare --diffs diffs \
        --old-manifest archive/2026-11-01/site_data/manifest.json
```

The site's Compare view, the endings table's Δ column, and the comparison card
under a probe result all read `compare.json.gz` plus one `.wdx` per ending.

## Which first move is best?

```sh
./wtb links --title "Bread" --end "Wheat"
```

Lists every out-link of `Bread`, annotated with its distance to `Wheat`.  The
best move is the one with distance `d - 1`, where `d` is the distance of the
current article.  `--tsv` gives machine-readable output.

## Add a new ending

Any article can be an ending.  Put one title per line in a file:

```sh
cat > my_endings.txt <<'EOF'
Wheat
Bread
Sourdough
EOF
./wtb gen --graph graph --endings my_endings.txt --out endings --threads 8 --date 20261201
./wtb probe --end "Sourdough" --counts
```

`wtb gen` resolves redirects, skips duplicates and unknown titles, and writes
each table atomically.  Existing tables are skipped, so the command is
resumable.  A single BFS on this machine takes roughly 4–10 seconds.

The hosted site can run this for you in English or Polish.  Type an article
with no precomputed table into the ending box and request it.  Anyone with a
GitHub account can submit the pre-filled issue, which records the wiki.  The
maintainer's matching local worker usually publishes the table in 8–15 seconds
(English) or 4–10 seconds (Polish); if it is offline, the wiki-specific
[on-demand workflow](../.github/workflows/ondemand.yml) takes over and may take
a few minutes.  The browser then loads the table from `ondemand/` or
`pl/ondemand/` on Hugging Face like any other ending.  Requests are limited to
one per 10 seconds per author across both wikis; see
[`ONDEMAND.md`](ONDEMAND.md).

## Python

```python
import sys
sys.path.insert(0, "scripts")
from tablebase import Graph, Tablebase

g = Graph("graph")
tb = Tablebase(g, "endings", "Wheat")

tb.distance("Bread")                         # 1
[g.title(u) for u in tb.layer(2)][:3]        # first three 2-click articles
[g.title(u) for u in tb.path("Delisha")]     # shortest path
```

The reader memory-maps the graph and decompresses one table at a time, so
opening a table costs about the same as `wtb probe`.

## Rebuild the manifest

```sh
./wtb index --graph graph --endings endings --out index/endings.tsv
```

This scans `.wtd` headers and writes `index/endings.tsv` plus
`index/summary.json`.  `scripts/generate.sh` does it automatically after each
run.

## Verify tables

```sh
./wtb probe --end "Wheat" --check     # full optimality check for one ending
scripts/check_tables.sh               # 20 random endings
ALL=1 scripts/check_tables.sh         # every generated ending
```

`--check` verifies the header counts and the BFS condition
`dist[u] = 1 + min dist[out-neighbour]` over the whole graph.  It is the
strongest offline check; it does not compare against live Wikipedia.

`scripts/verify_files.py` is a complementary file-integrity check: it
decompresses every table and validates the header, payload size, target
distance and layer histogram.  Use `--sample N` for a quick pass.

## Caveats

- Distances use every internal link in the parsed page, including links
  generated by templates, navigation boxes, infoboxes and references.  Some
  speedrun communities forbid certain link types; this database is the
  "all internal links" variant.
- The graph is a snapshot (see `dumps/SNAPSHOT`).  New articles and edited
  links are not included.
- `255` in a `.wtd` file means unreachable (no path in this snapshot).  It is
  also used as a safety cap for distances above 254, which have not been
  observed.
