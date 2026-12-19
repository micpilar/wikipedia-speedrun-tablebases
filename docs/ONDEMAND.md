# On-demand ending requests

The precomputed tables cover **10,029 English** and **9,391 Polish** endings.
Any other namespace-0 article in either wiki can be requested from the site.
This page describes how the request queue works, how the fast local worker and
the GitHub Actions fallback coordinate, and how to operate both workers.

The probe asks **both wikis by default**. Manual searches resolve titles through
Wikipedia's interlanguage links, so English `Anthrax` maps to Polish `Wąglik`
instead of the disambiguation page.  A title found in only one snapshot does not
disappear: the other wiki gets a clear status row, and any selected wiki without
a precomputed table offers its own request action.  When both selected wikis need
a table, **Request both tables** opens one combined GitHub issue for both
workers.

The **Article → article** random run follows Wikipedia's interlanguage links:
every row is an English article and its Polish counterpart, so the two wikis
never fall back to same-spelling titles.  For example, the English disease
article `Anthrax` pairs with Polish `Wąglik`, not with the Polish disambiguation
page `Anthrax`.

The default run prefers an ending that already has a precomputed table in the
selected wikis; a wiki without a table shows the normal request card instead of
dropping the pair.  The **no table in EN or PL** button forces a dual probe and
picks an ending whose mask is 0, so both wikis offer request cards.

The pool is generated from the Polish `langlinks` dump into
`web/shared-pairs.json.gz` (see `scripts/make_shared_pool.py`), so a cold random
run does not have to search both title indexes shard by shard:

```sh
scripts/download_langlinks.sh        # ~270 MB, once per snapshot; local only
python3 scripts/make_shared_pool.py  # join the dump with both snapshots
```

The dump is never uploaded.  Only the compact pair pool ships with the app.

## The queue is GitHub issues

When a title has no table, the site opens a pre-filled issue titled
`[ending] Article title`.  A single-wiki body starts with a `Wiki: en` or
`Wiki: pl` line, followed by a `Request ID` and a `Requested from` URL.  A
dual-wiki request keeps the same issue title prefix and carries one metadata
block per wiki:

```
Wiki: en
Ending: Anthrax
Start: Poland
Request ID: od-...-en

Wiki: pl
Ending: Wąglik
Start: Polska
Request ID: od-...-pl
```

Anyone with a GitHub account can submit one.  The queue is the set of **open**
issues whose titles start with `[ending]`.  Each `Wiki:` block is one work item:
the English worker only processes English blocks and the Polish worker only
Polish blocks, using that block's ending, start title and request id.  A
request for one graph can never be computed against the other.

A single-wiki issue closes when its table is published, when the title is
invalid, or when the request fails.  A combined issue stays open until every
requested wiki has finished (done or failed), because each wiki records its own
outcome; the shared done/failed label and closure happen only when the last part
finishes.

Requests created before Polish support have no `Wiki:` line and are treated as
English.  `[ending pl] Article` is also accepted for compatibility, but the web
site always uses `[ending]` plus the body marker so the `issues.opened` workflow
trigger matches.

## Rate limit

`scripts/ondemand_queue.py` enforces, per GitHub author across both wikis:

- **one submission every 10 seconds**, measured between issue creation times;
- **at most three open requests** at a time.

A combined issue is one submission and counts once toward both limits, even
though it contains work for both wikis.

The site also keeps a 10-second client-side cooldown, but the server-side check
is authoritative: a user cannot bypass it by opening issues directly, by
switching wikis, or by submitting while the worker is offline.

Cooldown violations are deferred rather than discarded: the worker sleeps for
the remaining seconds and then computes the request.  Too many open requests
are closed with an explanatory comment.

## Fast path: the local workers

Two workers run on the machine that already has the graphs and the compiled
`wtb` binary.  The English worker maps `graph/`, the Polish worker maps
`pl/graph/`.  Each polls the issue queue every five seconds.  A single-wiki
issue is claimed with `ondemand-processing`; a combined issue uses per-wiki
claims (`ondemand-processing-en` / `ondemand-processing-pl`, plus the shared
`ondemand-processing` marker while either part is active) so the two wiki
workers can run in parallel.  The worker resolves its title against that wiki's
snapshot, computes the reverse BFS, uploads the table, updates the wiki's
on-demand index, comments the live probe URL, and marks its part done.  A
single-wiki issue closes immediately; a combined issue closes only when every
requested wiki has finished.

Typical timings on the current laptop:

| Step | English | Polish |
|---|---:|---:|
| Resolve title | < 0.2 s | < 0.2 s |
| Reverse BFS | ~4–8 s | **~1 s** |
| Upload `.wtd` + JSON | 3–8 s | 3–8 s |
| Merge the on-demand index | < 1 s | < 1 s |
| **Issue created → closed** | **8–15 s** | **4–10 s** |

The workers only need reverse edges.  `wtb gen` opens `reverse.bin`,
`titles.bin`, `all_titles.bin`, and `pageids.bin`; `forward.bin` is not mapped.
That cut a single English table BFS from about 7.5 s to 3.9 s on this machine and
let the Actions cache shrink from 6.2 GB to 3.5 GB.

### Control script

The services are **systemd user units**, so no root is required.  Linger is
enabled for the account, which means they keep running while the user is logged
out as long as the machine is on.

```sh
./ondemand install     # write both units under ~/.config/systemd/user/
./ondemand enable      # start both now and at login
./ondemand start       # start both without enabling
./ondemand stop        # stop both and mark both heartbeats offline
./ondemand restart
./ondemand status      # service state, both heartbeats, and the queue
./ondemand logs        # journalctl --user -u wikipedia-ondemand -u wikipedia-ondemand-pl -f
./ondemand queue       # list open requests with EN/PL markers
./ondemand run         # both workers in the foreground (Ctrl-C to stop)
./ondemand once        # drain both queues once, then exit
```

Requirements for the worker account:

- `gh` authenticated with permission to edit issues in the repository;
- `hf` (or `HF_TOKEN`) authenticated with write access to the dataset;
- `graph/` and `pl/graph/` for the current snapshots, plus a built `./wtb`;
- Python 3.10+ with `huggingface_hub`.

Stop both workers before replacing either graph during a snapshot rebuild:

```sh
./ondemand stop
scripts/rebuild_snapshot.sh 20261201 2026-11-01     # English
scripts/rebuild_pl_snapshot.sh 20261201 2026-11-01  # Polish, when present
./ondemand start
```

## Heartbeats and the Actions fallback

Each worker writes a small JSON document to its repository variable at most once
a minute:

- English: `ONDEMAND_WORKER`
- Polish: `ONDEMAND_WORKER_PL`

```json
{
  "version": 1,
  "seen": "2026-12-07T06:20:57Z",
  "wiki": "pl",
  "state": "online",
  "queue": 0,
  "host": "laptop",
  "pid": 12345,
  "last_title": "Frytki",
  "last_seconds": 8.2
}
```

The Actions workflow runs one matrix job per wiki and reads that wiki's
heartbeat.  It skips compute when the state is `online` and the heartbeat is at
most **180 seconds** old.  Otherwise it takes over:

- on an `issues.opened` event, for every wiki named in the issue body (both
  matrix jobs for a combined issue, one for a single-wiki issue);
- every 10 minutes on a schedule, for any wiki with queued requests (a combined
  open issue counts for both wikis);
- on `workflow_dispatch`, for the selected wiki, even if the local worker is
  online.

The fallback restores a **reverse-only** Actions cache keyed by wiki and
snapshot date:

- English: `graph-rev-en-<date>-v2`
- Polish: `graph-rev-pl-<date>-v2`

On a cache miss it downloads `meta.txt`, `all_titles.bin`, `titles.bin`,
`pageids.bin`, and `reverse.bin` from that wiki's Hugging Face graph directory
using parallel HTTP range requests (`scripts/download_graph.py`), checks the
article count against the wiki manifest, builds `wtb`, and then runs the same
`ondemand_worker.py --drain --wiki <wiki>` loop.  The compiled `wtb` binary is
also cached by source hash, so later fallback runs skip the dependency install
and build.  A stale per-wiki claim (or legacy `ondemand-processing` label)
older than 15 minutes can be taken over, so a crashed worker does not strand an
issue.

If a worker is stopped cleanly, `./ondemand stop` writes an `offline` heartbeat
for both wikis immediately, so the next issue triggers the fallback without
waiting for the 180-second timeout.  If the machine sleeps or a process is
killed, that heartbeat simply goes stale.

## Publishing and index concurrency

`scripts/ondemand_publish.py` is shared by both paths:

1. build an index entry from the generated `.json`, including its wiki;
2. upload the `.wtd` and `.json` in one commit (named by node id, so
   republishing the same ending/snapshot is idempotent);
3. re-read that wiki's index, merge the entry, and commit with the current
   dataset head as `parent_commit`;
4. retry on a head conflict.

The dataset layout is:

| Wiki | Tables and metadata | Index |
|---|---|---|
| English | `ondemand/` | `ondemand/index.json` |
| Polish | `pl/ondemand/` | `pl/ondemand/index.json` |

The two indexes are deliberately separate: node ids are local to each graph and
must never be mixed.  If another writer already published the same ending, the
existing entry wins and the issue still closes successfully.  The index is
small JSON; the table payload is the only large file.

## Labels

| Label | Meaning |
|---|---|
| `ondemand-processing` | shared marker while any single or combined part is computing |
| `ondemand-done` | requested table(s) published and issue closed |
| `ondemand-failed` | invalid title or compute/upload failure |
| `ondemand-processing-en` / `ondemand-processing-pl` | combined request claimed by that wiki's worker |
| `ondemand-done-en` / `ondemand-done-pl` | that wiki's table was published or already existed |
| `ondemand-failed-en` / `ondemand-failed-pl` | that wiki's part failed |

A stale per-wiki claim (or legacy `ondemand-processing` label) is removed
automatically after 15 minutes.  The shared `ondemand-processing` label is
cleared once no per-wiki claim remains.

## Failure handling

- Unknown title or a redirect to a non-article: that wiki's part is marked
  failed with an explanation.  A single-wiki issue closes with
  `ondemand-failed`; in a combined issue the other wiki can still finish, and
  the issue closes with `ondemand-failed` once every requested wiki is done or
  failed.
- Compute or upload error: the part is marked failed with the error and
  `ondemand-failed` (as above); the user can resubmit or request the missing
  wiki again.
- If a worker dies mid-claim, the Actions fallback or the next worker start
  takes over after the stale-claim timeout.
- If GitHub or Hugging Face is temporarily unavailable, the request stays
  queued; the worker retries on its next poll.
- If a manual probe title is missing from one wiki, the available result stays
  on screen and a status row explains the unavailable wiki instead of dropping
  it.  A selected wiki without a precomputed table shows its own request action;
  when both need tables, one combined issue can request both.

## Security notes

- The worker only executes a fixed command (`wtb gen`) with a title that has
  been resolved against the selected graph.  Issue bodies are never executed.
- Titles are limited to 200 characters, control characters are rejected, and
  only namespace-0 articles resolve.
- The GitHub issue author is the rate-limit identity.  Creating issues requires
  a GitHub account; the queue is public and auditable.
- No article text or links are stored in the repository; only derived tables
  and metadata reach the Hugging Face dataset.
