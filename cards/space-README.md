---
title: Wikipedia Speedrun Probe
emoji: 🧭
colorFrom: blue
colorTo: yellow
sdk: static
pinned: false
license: mit
short_description: Exact click distances across English and Polish Wikipedia
---

# WikiSpeed Tablebases — live probe

**How many clicks is it from any English or Polish Wikipedia article to a curated
ending?**

This static site answers that exactly, using precomputed reverse-BFS distance tables
built from the **2026-12-01** dumps of both wikis. It fetches one table from a
Hugging Face dataset and does all decompression, path reconstruction and layer
browsing in your browser. There is no query server.

| | English | Polish |
|---|---:|---:|
| Endings | **10,029** | **9,391** |
| Articles | **7,272,843** | **1,716,349** |
| Unique links | **717,825,622** | **105,509,472** |
| Mean distance | **3.053** clicks | **3.189** clicks |
| Maximum observed | **6** clicks | **9** clicks |
| Compressed tables | **12.47 GB** | **2.76 GB** |

- Switch wikis with the **EN / PL** control in the header.
- Paths are exact shortest paths, not heuristics.
- A **Languages** view compares graph statistics and 9,403 matched concepts.
- An English **Compare** view shows distance jumps against the previous dump.
- A **Random** view samples only articles the pipeline actually analyzed.
- **On-demand endings:** request any other article in **either wiki** and the
  matching local worker (or the GitHub Actions fallback) computes and publishes
  its table. A dual-wiki probe can request both tables in one combined issue;
  a title missing from one wiki gets a status row instead of disappearing.

## Links

- [Full dataset](https://huggingface.co/datasets/micpilar/wikipedia-speedrun-tablebases)
- [Source code](https://github.com/micpilar/wikipedia-speedrun-tablebases)
- [GitHub Pages mirror](https://micpilar.github.io/wikipedia-speedrun-tablebases/)
- [Format specification](https://github.com/micpilar/wikipedia-speedrun-tablebases/blob/main/docs/FORMAT.md)

## How it works

Each ending has a `.wtd` file: a small header followed by one `uint8` per article,
zstd-compressed. `0` is the ending, `1–N` are exact click distances (up to 6 in
English, 9 in Polish), and `255` means the article cannot reach the ending in this
snapshot. The browser decompresses the table with `fzstd`, then follows out-links
that decrease the distance by exactly one to reconstruct a shortest path.

Only namespace-0 articles are nodes; redirects are resolved to their final article;
template, navbox and citation links are included because `pagelinks` includes them.
The graphs are snapshots, so pages edited after 2026-12-01 can differ from the live site.

In either wiki, if an ending has no precomputed table, the ending box offers to
request it. Anyone with a GitHub account can submit the pre-filled issue, which
carries a `Wiki: en` or `Wiki: pl` marker; the matching local worker or Actions
fallback runs the same reverse BFS, uploads the `.wtd` under `ondemand/` (English)
or `pl/ondemand/` (Polish) and merges it into that wiki's index. The browser polls
the index and then loads the new table like any other ending.

The English Compare view matches articles by stable Wikipedia page id (not
title-sorted node id) and fetches one compact `.wdx` diff per ending, so it can show
the previous distance without shipping a second copy of the old tables. Polish has
one snapshot, so the Compare controls are hidden under `?wiki=pl`. The Random view
excludes each wiki's shared unreachable core (2,191 English, 650 Polish), so every
generated start has a finite distance to every precomputed ending; Polish random
runs also skip the five endings that have no inlinks.

## License and attribution

The site code is MIT-licensed. Data derived from English and Polish Wikipedia is
distributed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
This project is not affiliated with the Wikimedia Foundation.

Built by **DeepSeek V4.1 Flash** in **OpenCode**, from a specification and review by
[@micpilar](https://github.com/micpilar).
