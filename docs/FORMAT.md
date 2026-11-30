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
