# On-disk formats

All integers are little-endian.  Structs are packed (no padding).

## Node numbering

Nodes are the namespace-0 pages of English Wikipedia that are **not**
redirects, sorted by title (bytewise).  Node `0` is the alphabetically first
article.  Titles are stored with spaces, not MediaWiki's database underscores.

An edge `u -> v` means: from article `u`, one click on an internal link can
land on article `v`.  Redirect targets are resolved, duplicate links and
self-links are removed, and links to non-namespace-0 pages or red links are
dropped.

## `graph/titles.bin`

```
char     magic[4] = "WTT1"
uint32   n
uint64   offsets[n+1]
char     blob[]
```

`title(i) = blob[offsets[i] : offsets[i+1]]`.

## `graph/all_titles.bin`

Like `titles.bin`, but includes redirect titles as well as article titles.
The lookup value is the final article node, or `0xFFFFFFFF` if the redirect
does not lead to a namespace-0 article.

```
char     magic[4] = "WTA1"
uint32   n
uint64   offsets[n+1]
uint32   target[n]
char     blob[]
```

## `graph/pageids.bin`

```
char     magic[4] = "WTP1"
uint32   n
uint32   page_id[n]
```

## `graph/forward.bin`, `graph/reverse.bin`

Compressed sparse row (CSR) adjacency.

```
char     magic[4] = "WTF1" (forward) or "WTR1" (reverse)
uint32   n
uint64   m
uint32   offsets[n+1]
uint32   edges[m]
```

Neighbours of node `u` are `edges[offsets[u] : offsets[u+1]]`.

## `endings/<shard>/<node>.wtd`

`shard` is the low byte of the node number in lowercase hex (`00`..`ff`).
The file stores one distance per node.

```
char     magic[4] = "WTD1"
uint32   version            // 1
uint32   article_count      // n
uint32   target_idx         // ending node
uint32   target_page_id
uint8    max_distance
uint8    flags              // bit 0: zstd-compressed payload
uint16   reserved
uint64   uncompressed_size  // n
uint64   compressed_size
uint32   counts[256]        // counts[d] = #nodes at distance d; [255] = unreachable
uint64   build_time_ms
uint64   dump_date          // YYYYMMDD
uint8    payload[compressed_size]
```

`payload[i]` is the minimum number of clicks from node `i` to the ending, or
`255` if the ending is unreachable.  `payload[target_idx] == 0`.

The zstd frame has a checksum enabled.  A file is written to a temporary name
and atomically renamed, so interrupted generation leaves no partial `.wtd`.

## `diffs/<shard>/<node>.wdx`

A compact per-ending difference between two snapshots.  `shard` is the low byte
of the **new** ending node in lowercase hex; the filename is the new node number.
The payload is indexed by new node id.

```
char     magic[4] = "WTDX"
uint32   version             // 1
uint32   article_count       // new graph n
uint32   target_idx          // new ending node
uint32   old_target_idx      // old ending node, or 0xFFFFFFFF
uint32   target_page_id
uint8    flags               // bit 0: zstd-compressed payload
uint8    reserved[3]
uint64   uncompressed_size   // = article_count
uint64   compressed_size
uint8    payload[compressed_size]
```

Each payload byte describes the old distance for that new article:

| Byte | Meaning |
|---:|---|
| `0` | distance is unchanged |
| `1..99` | old distance, when it differs from the new distance |
| `100+d` | new distance is unreachable; old distance was `d` (0..99) |
| `254` | article did not exist in the old snapshot |
| `255` | old distance was unreachable; new distance is reachable |

To reconstruct the old distance for an article, take the new distance from the
new `.wtd`: byte `0` means "same as new", `1..99` is the literal old distance,
`100+d` and `255` mean unreachable, and `254` means no old article.  The encoding
works because observed distances are at most 6; `100..199` is free for the
unreachable marker and `254`/`255` are sentinels.

The matching between snapshots uses the stable Wikipedia page id, not the node
id: titles are sorted, so an insertion shifts later node numbers.  Old tables are
not duplicated in the published dataset; the `.wdx` arrays are enough to show
every changed distance and are aligned with the new node order.

A sibling `<node>.json` records the ending title, both target indices, counts of
faster/slower/unchanged articles, added and removed articles, reachability
changes, the delta histogram, and both mean distances.  `diffs/summary.json`
folds the graph-level counts for the whole snapshot pair.

## Shortest-path reconstruction

Given `dist` for ending `E` and start `S` with `dist[S] = d`, a shortest path
is obtained by repeatedly moving to a forward neighbour `v` with
`dist[v] = dist[current] - 1`.  At least one such neighbour exists for every
reachable non-target node, which is what `wtb probe --check` verifies.

## Why `uint8` distances

The English Wikipedia link graph has a small diameter (almost all articles are
within a handful of clicks of a vital article), so 254 is a comfortable
ceiling.  The largest value observed in the Level 3/4 runs is 6.  `255` is
reserved for "unreachable" (or, in principle, a distance of 255 or more, which
has not been observed).  One byte per article keeps a full distance table at
~7 MB before compression; zstd typically reduces it to roughly 1 MB.
