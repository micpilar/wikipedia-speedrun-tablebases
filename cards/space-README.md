---
title: Wikipedia Speedrun Probe
emoji: 🧭
colorFrom: blue
colorTo: yellow
sdk: static
pinned: false
license: mit
short_description: Exact click distances across 7.27M Wikipedia articles
---

# WikiSpeed Tablebases — live probe

**How many clicks is it from any Wikipedia article to one of 10,029 endings?**

This static site answers that exactly, using precomputed reverse-BFS distance tables
built from the **2026-12-01** English Wikipedia dump. It fetches one ~1.2 MB table
from a Hugging Face dataset and does all decompression, path reconstruction and
layer browsing in your browser. There is no query server. This release is
**English Wikipedia only**; other language editions and MediaWiki projects are
not included.

- **10,029** endings · **7,272,843** articles · **717,825,622** links
- Mean distance **3.053** clicks; maximum observed **6**
- 12.47 GB of compressed `uint8` distance tables
- Paths are exact shortest paths, not heuristics
- A **Compare** view shows distance jumps against the previous dump
- A **Random** view samples only articles the pipeline actually analyzed
- **On-demand endings:** request any other English Wikipedia article and the
  local worker (or the GitHub Actions fallback) computes and publishes its table

## Links

- [Full dataset](https://huggingface.co/datasets/micpilar/wikipedia-speedrun-tablebases)
- [Source code](https://github.com/micpilar/wikipedia-speedrun-tablebases)
- [GitHub Pages mirror](https://micpilar.github.io/wikipedia-speedrun-tablebases/)
- [Format specification](https://github.com/micpilar/wikipedia-speedrun-tablebases/blob/main/docs/FORMAT.md)

## How it works

Each ending has a `.wtd` file: a small header followed by one `uint8` per article,
zstd-compressed. `0` is the ending, `1–6` are exact click distances, and `255`
means the article cannot reach the ending in this snapshot. The browser decompresses
the table with `fzstd`, then follows out-links that decrease the distance by exactly
one to reconstruct a shortest path.

Only namespace-0 articles are nodes; redirects are resolved to their final article;
template, navbox and citation links are included because `pagelinks` includes them.
The graph is a snapshot, so pages edited after 2026-12-01 can differ from the live site.

If an ending has no precomputed table, the ending box offers to request it.
Anyone with a GitHub account can submit the pre-filled issue; the local worker
or Actions fallback runs the same reverse BFS, uploads the `.wtd` under
`ondemand/` and merges it into `ondemand/index.json`.
The browser polls that index and then loads the new table like any other ending.

The Compare view matches articles by stable Wikipedia page id (not title-sorted node id)
and fetches one compact `.wdx` diff per ending, so it can show the previous distance
without shipping a second copy of the old tables. The Random view excludes the shared
2,191-article unreachable core, so every generated start has a finite distance to every
precomputed ending.

## License and attribution

The site code is MIT-licensed. Data derived from English Wikipedia is distributed
under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). This project
is not affiliated with the Wikimedia Foundation.

Built by **DeepSeek V4.1 Flash** in **OpenCode**, from a specification and review by
[@micpilar](https://github.com/micpilar).
