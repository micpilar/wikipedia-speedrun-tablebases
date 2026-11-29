# Algorithm and complexity

## Graph

Let `G = (V, E)` be the directed article graph:

- `V` = namespace-0 pages that are not redirects.
- `(u, v) in E` if article `u` contains at least one internal link that lands
  on article `v` after redirect resolution.

`|V|` is about 7 million for the 2026-11-01 English Wikipedia dump.  `|E|` is
on the order of several hundred million after de-duplication.

## Tablebase for one ending

For a fixed ending `e`, define

```
dist_e(v) = min { k >= 0 : there is a path v -> ... -> e of length k }
```

with `dist_e(e) = 0` and `dist_e(v) = infinity` if no path exists.

`dist_e` is exactly the BFS distance from `e` in the **reverse** graph
`G^R = (V, {(v, u) : (u, v) in E})`.  A queue-based BFS visits each node and
each reverse edge at most once:

```
dist[*] = infinity
dist[e] = 0
queue = [e]
while queue not empty:
    u = pop(queue)
    for v in reverse_neighbours(u):
        if dist[v] == infinity:
            dist[v] = dist[u] + 1
            push(v)
```

Correctness is the standard BFS argument: nodes leave the queue in
non-decreasing distance order, so the first time a node is discovered is via a
shortest path.  The generator also verifies the optimality condition
`dist[v] <= 1 + min_{v->w} dist[w]` for every node when `--check` is used.

### Complexity

- Time per ending: `O(|V| + |E|)`.
- Memory per worker: `O(|V|)` (one byte per node plus a 32-bit queue).
- Output: `|V|` bytes before compression.

Searches for different endings are completely independent.  The generator
runs one BFS per worker thread and writes each result atomically, so it scales
across cores and can be resumed.

## Why not all endings?

There are `|V|` possible endings.  Storing one byte per (start, ending) pair
would require `|V|^2` bytes, about 50 TB for 7 million articles, before any
compression.  That is the same reason chess tablebases are restricted by
material: the full state space is too large.

Instead the database precomputes a curated set of endings (the vital-article
lists used by speedrun sites) and provides `wtb gen` for any additional
ending.  A single new ending costs one BFS, typically seconds on this graph.

## Why `pagelinks` rather than wikitext parsing

`pagelinks` is MediaWiki's own parsed link table.  It already resolves template
transclusion, parser functions and the many wikitext edge cases, and it is
orders of magnitude smaller than the full article XML dump.  The trade-off is
that it records every internal link in the page source, including links in
navigation boxes and references.  Different speedrun communities draw the line
differently; this tablebase is the "all internal links" variant.

## Relation to chess tablebases

A chess tablebase maps a position to a game-theoretic value and a
distance-to-mate/zeroing metric.  Here the "position" is the current article,
the only move is "follow an internal link", the graph is directed and
unweighted, and the metric is distance to the target article.  The `.wtd` file
is the analogue of a distance-to-mate table: it stores the metric for every
state, and a probe reconstructs an optimal move sequence.
