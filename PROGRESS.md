# Progress log

## 2026-11-28 / 29

### Snapshot

- English Wikipedia dump: **2026-11-01** (files published under `latest/`).
- Downloaded and MD5-verified:
  - `enwiki-latest-page.sql.gz` — 2,426,942,287 bytes
  - `enwiki-latest-redirect.sql.gz` — 188,211,625 bytes
  - `enwiki-latest-linktarget.sql.gz` — 1,452,254,955 bytes
  - `enwiki-latest-pagelinks.sql.gz` — 7,190,531,809 bytes
- Checksums taken from `enwiki-latest-md5sums.txt` (2026-11-01).

### Design

- Graph nodes: namespace-0 pages that are not redirects.
- Edges: internal links after redirect resolution, duplicate removal and self-link removal.
- Tablebase for ending E: one `uint8` distance per node (minimum clicks to E,
  255 = unreachable), zstd-compressed. This is the reverse-BFS distance map.
- Default ending set: Wikipedia:Vital articles Level 3 (~1,000) and Level 4
  (~10,000). Any other title can be added by running `wtb gen`.

### Milestones

- [x] Inspect existing `tb` / `chesstb` generators for format inspiration.
- [x] Download dumps and verify MD5.
- [x] Implement `wtb build` (SQL dump -> CSR graph).
- [x] Implement `wtb gen` (parallel reverse BFS -> `.wtd`).
- [x] Implement `wtb probe` (info, counts, layers, paths, random starts, checks).
- [x] Implement `wtb index` (manifest).
- [x] Fetch vital-article ending lists (`endings/vital3.txt`, `endings/vital4.txt`).
- [ ] Build graph and record statistics.
- [ ] Benchmark BFS throughput.
- [ ] Generate tablebases (Level 3 first, then Level 4).
- [ ] Validate graph/tablebases against live Wikipedia links.
- [ ] Write final README with measured statistics.

### Storage

Primary: `~/Documents/wikipedia` (420 GB free).
Spill: `/media/ssd` (`/dev/sda1`, 446 GB free). `/dev/sdb1` is mounted at
`/run/media/micpilar/hdd` and is root-owned; not needed so far.
