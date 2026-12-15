# FAQ

### Does this work for other languages or other wikis?

Not yet. Every table in this release is built from the English Wikipedia
`pagelinks` dump. The pipeline is generic over a MediaWiki link dump, but another
language edition or project (Wiktionary, Wikivoyage, a Fandom wiki, …) needs its
own graph build and its own set of tables; distances cannot be reused across
graphs. On-demand requests are limited to articles in the English Wikipedia
snapshot.

### Why are the distances so short? Everything seems to be 3–6 clicks away.

The English Wikipedia link graph is extremely well connected, and the default
endings are deliberately broad "vital" articles.  A typical article links to a
handful of broad topics (countries, years, sciences, taxonomy, etc.), and those
topics link onward to the ending.  In the 2026-12-01 snapshot the largest distance observed across all 10,029
endings is **6**; most endings top out at 5.

This is a property of the graph, not a bug.  You can confirm a path yourself
with `wtb probe --end E --start S`, which prints the exact sequence of articles
and checks at each step that the distance decreases by one.

### Why does `Wheat` have thousands of direct in-links, including unrelated articles?

`pagelinks` contains every internal link in the parsed page, not just prose
links.  Navigation boxes, infoboxes, taxoboxes and citation templates can add
links to broad articles such as `Wheat`, `ISBN`, `Digital object identifier` or
`Taxonomy (biology)`.  This is the "all internal links" variant of the game.

Some speedrun communities exclude navboxes, infoboxes or references.  Building
that variant requires link provenance (which part of the page produced each
link), which the `pagelinks` table does not provide.  It would need wikitext or
rendered-HTML parsing and is left as future work.

### Why is `ISBN` the most-linked article?

Citation templates generate links to identifier articles such as `ISBN`,
`ISSN`, `DOI` and `Wayback Machine`.  The top in-link list is dominated by
these template hubs.  They are real clickable links on the rendered page, but
they are not prose.

### What exactly is a "click"?

An edge `A -> B` means that article `A` contains an internal link that lands on
article `B`:

- redirects are resolved to their final namespace-0 article (one click);
- links to other namespaces, red links and interwiki links are dropped;
- duplicate links and self-links are removed;
- links to sections count as a link to the article.

### Why 255?

Distances are stored as one byte per article.  `255` means "unreachable".
Reachable distances are at most 254; the largest observed is 6.  The generator
caps the search at 254 and would classify anything deeper as unreachable, but
that has not occurred for the default sets.

### Why not precompute every article as an ending?

There are 7.26 million articles.  A full distance matrix would be
`7.26M × 7.26M` bytes, about 50 TB before compression.  That is the same reason
chess tablebases are restricted by material.

Instead the database ships with curated ending sets and can generate any other
ending on demand: one reverse BFS takes seconds and produces a ~1.2 MB file in
English or ~0.3 MB in Polish. Run `wtb gen --endings my_endings.txt ...` and the
new table is immediately queryable.

### Why does the site search backwards from the ending?

Because that is the reusable direction.  A reverse BFS from one ending computes
the distance from every one of the 7.26M articles to that ending in one pass, so
one ~1.2 MB table answers every possible start.  A forward search from a single
start would only answer that start.  For a one-off pair, `wtb path` runs a
bidirectional search instead and typically meets after a few thousand nodes; see
[`ALGORITHM.md`](ALGORITHM.md).

On the website, type any article into the ending box and probe English, Polish
or both.  If a wiki has the article but no table, the site offers a pre-filled
GitHub issue marked with that wiki.  Anyone with a GitHub account can submit
one.  The matching local worker usually answers in seconds; if its heartbeat is
stale, the wiki-specific
[`ondemand` workflow](https://github.com/micpilar/wikipedia-speedrun-tablebases/blob/main/.github/workflows/ondemand.yml)
runs the same BFS on a cached graph.  Either path uploads the table to
`ondemand/` (English) or `pl/ondemand/` (Polish) on Hugging Face, and the page
picks it up automatically.  Requests are limited to one per 10 seconds per
author across both wikis and at most three open requests.  See
[`ONDEMAND.md`](ONDEMAND.md) for the queue and worker details.

### How long does an on-demand table take?

Usually **8–15 seconds** in English and **4–10 seconds** in Polish from opening
the issue to the table appearing.  The local worker already has the graph, so the
reverse BFS takes about 4–8 seconds in English and about 1 second in Polish; the
upload takes a few more.  If the laptop is offline, GitHub Actions takes over for
that wiki: it restores a reverse-only graph cache (3.5 GB English), builds `wtb`,
and drains the queue, which usually takes a few minutes.  The workflow runs on
issue creation and every 10 minutes while a backlog exists.

### How do I add an ending?

```sh
echo "Sourdough" > my_endings.txt
./wtb gen --graph graph --endings my_endings.txt --out endings --threads 8 --date 20261201
./wtb probe --end "Sourdough" --counts
```

Redirects and duplicate titles are handled automatically.  Existing tables are
skipped, so the command can be interrupted and resumed.

### Why do live-API checks sometimes disagree?

The dump is a snapshot (2026-12-01).  Articles edited after that date can have
gained or lost links.  `scripts/validate.py` queries the last revision
timestamp and skips pages edited after the snapshot; for unedited pages the
graph matched the API exactly in our checks (e.g. `Gastroenteritis`, 449/449
out-links).

### How do I update to a newer dump?

```sh
# Wait for a monthly dump, then build, archive the old snapshot, and diff.
scripts/wait_for_dump.sh 20261201
scripts/rebuild_snapshot.sh 20261201 2026-11-01
```

The rebuild script uses temporary folders and only moves the previous graph,
tables and site data into `archive/<old-date>/` after the new set is complete.
To do it by hand, see [`USAGE.md`](USAGE.md).

`wtb gen` records the dump date in each `.wtd` and refuses to reuse a table
from a different dump, so a rebuild cannot silently mix snapshots.

### What changed between two dumps?

The site's **Compare** view recomputes every ending from the new dump and matches
articles by stable Wikipedia page id.  For each ending it reports how many
articles got closer, how many got farther, the distance histogram, and the
biggest individual jumps.  The endings table also has a Δ column and the probe
result can show the previous distance for that start/end pair.

The published diff is a compact `.wdx` byte per article, not a copy of the old
tables.  See [`FORMAT.md`](FORMAT.md) for the encoding.

### Are random articles always analyzed?

Yes.  The generator samples only namespace-0 non-redirect articles present in the
graph, and by default excludes the shared 2,191-article unreachable core.  A
generated start therefore has a finite distance to every precomputed ending.  The
website uses the same exclusion list (`site_data/unreachable.json.gz`).

### Why is generation memory-bandwidth bound?

Each BFS reads the reverse adjacency of every reachable node, about 718M edges
(2.9 GB) for this graph.  Six workers scanning simultaneously saturate the
laptop's memory subsystem, so adding more threads does not help much.  The final Level 4 pass wrote
9,026 new tables in 3 h 0 min, about 0.83 new endings/s on this machine.

### Can I query the data without the C++ tools?

Yes.  `scripts/tablebase.py` memory-maps the graph and decompresses `.wtd`
files with libzstd through `ctypes`; it has no third-party dependencies.  It
can also export every layer as a gzipped TSV.

### Where is the data?

The code and manifests are on
[GitHub](https://github.com/micpilar/wikipedia-speedrun-tablebases); the graph,
all 10,029 tables and the browser shards are on
[Hugging Face](https://huggingface.co/datasets/micpilar/wikipedia-speedrun-tablebases)
(about 20 GB). Locally, a build uses:

```
dumps/     original SQL dumps (~11 GB)
graph/     graph binaries (~6.2 GB)
endings/   one .wtd per ending (~1.2 MB each)
index/     manifest of generated tables
site_data/ browser shards (~1.6 GB)
```

Raw dumps, graph binaries and tables are excluded from git because they are
large and reproducible. The live browser probe is at
[micpilar.github.io/wikipedia-speedrun-tablebases](https://micpilar.github.io/wikipedia-speedrun-tablebases/).
