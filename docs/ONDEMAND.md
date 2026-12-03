# On-demand ending requests

The precomputed tables cover 10,029 endings.  Any other namespace-0 English
Wikipedia article can be requested from the site.  This page describes how the
request queue works, how the fast local worker and the GitHub Actions fallback
coordinate, and how to operate the worker.

## The queue is GitHub issues

When a title has no table, the site opens a pre-filled issue titled
`[ending] Article title`.  Anyone with a GitHub account can submit one.  The
issue body contains a `Request ID` and a `Requested from` URL so the worker can
link back to the probe.

The queue is the set of **open** issues whose titles start with `[ending]`.
A request is closed when its table is published, when the title is invalid, or
when the request fails.

## Rate limit

`scripts/ondemand_queue.py` enforces, per GitHub author:

- **one submission every 10 seconds**, measured between issue creation times;
- **at most three open requests** at a time.

The site also keeps a 10-second client-side cooldown, but the server-side check
is authoritative: a user cannot bypass it by opening issues directly or by
submitting while the worker is offline.

Cooldown violations are deferred rather than discarded: the worker sleeps for
the remaining seconds and then computes the request.  Too many open requests
are closed with an explanatory comment.

## Fast path: the local worker

The worker runs on the machine that already has `graph/` and the compiled
`wtb` binary.  It polls the issue queue every five seconds, claims an issue with
the `ondemand-processing` label, resolves the title, computes the reverse BFS,
uploads the table, updates `ondemand/index.json`, comments the live probe URL,
and closes the issue.

Typical timings on the current laptop:

| Step | Time |
|---|---:|
| Resolve title | < 0.2 s |
| Reverse BFS (7.26M nodes) | ~4 s |
| Upload `.wtd` + JSON (1.2 MB) | 3–8 s |
| Merge `ondemand/index.json` | < 1 s |
| **Issue created → closed** | **8–15 s** |

The worker only needs reverse edges.  `wtb gen` opens `reverse.bin`,
`titles.bin`, `all_titles.bin`, and `pageids.bin`; `forward.bin` is not mapped.
That cut a single-table BFS from about 7.5 s to 3.9 s on this machine and let the
Actions cache shrink from 6.2 GB to 3.5 GB.

### Control script

The service is a **systemd user unit**, so no root is required.  Linger is
enabled for the account, which means it keeps running while the user is logged
out as long as the machine is on.

```sh
./ondemand install     # write ~/.config/systemd/user/wikipedia-ondemand.service
./ondemand enable      # start now and at login
./ondemand start       # start without enabling
./ondemand stop        # stop and mark the heartbeat offline
./ondemand restart
./ondemand status      # service state, heartbeat, and open queue
./ondemand logs        # journalctl --user -u wikipedia-ondemand -f
./ondemand queue       # list open requests
./ondemand run         # foreground worker (Ctrl-C to stop)
./ondemand once        # drain the queue once, then exit
```

Requirements for the worker account:

- `gh` authenticated with permission to edit issues in the repository;
- `hf` (or `HF_TOKEN`) authenticated with write access to the dataset;
- `graph/` for the current snapshot and a built `./wtb`;
- Python 3.10+ with `huggingface_hub`.

Stop the worker before replacing `graph/` during a snapshot rebuild:

```sh
./ondemand stop
scripts/rebuild_snapshot.sh 20261201 2026-11-01
./ondemand start
```

## Heartbeat and the Actions fallback

The worker writes a small JSON document to the repository variable
`ONDEMAND_WORKER` at most once a minute:

```json
{
  "version": 1,
  "seen": "2026-12-03T16:00:00Z",
  "state": "online",
  "queue": 0,
  "host": "laptop",
  "pid": 12345,
  "last_title": "Bicerin",
  "last_seconds": 12.2
}
```

The Actions workflow reads `vars.ONDEMAND_WORKER`.  It skips compute when the
state is `online` and the heartbeat is at most **180 seconds** old.  Otherwise
it takes over:

- on an `issues.opened` event, it drains the queue;
- every 10 minutes on a schedule, it checks again and drains any backlog;
- on `workflow_dispatch`, it always runs, even if the local worker is online.

The fallback restores a **reverse-only** Actions cache keyed by snapshot date
(`graph-rev-<date>-v2`).  It downloads `meta.txt`, `all_titles.bin`,
`titles.bin`, `pageids.bin`, and `reverse.bin` if the cache misses, builds
`wtb`, and then runs the same `ondemand_worker.py --drain` loop.  A stale
`ondemand-processing` label older than 15 minutes can be taken over, so a
crashed worker does not strand an issue.

If the worker is stopped cleanly, `./ondemand stop` writes an `offline`
heartbeat immediately, so the next issue triggers the fallback without waiting
for the 180-second timeout.  If the machine sleeps or the process is killed, the
heartbeat simply goes stale.

## Publishing and index concurrency

`scripts/ondemand_publish.py` is shared by both paths:

1. build an index entry from the generated `.json`;
2. upload the `.wtd` and `.json` in one commit (unique filenames);
3. re-read `ondemand/index.json`, merge the entry, and commit with the current
   dataset head as `parent_commit`;
4. retry on a head conflict.

If another writer already published the same ending, the existing entry wins
and the issue still closes successfully.  The index is small JSON; the table
payload is the only large file.

## Labels

| Label | Meaning |
|---|---|
| `ondemand-processing` | claimed by the worker or fallback |
| `ondemand-done` | table published and issue closed |
| `ondemand-failed` | invalid title or compute/upload failure |

A stale `ondemand-processing` label is removed automatically after 15 minutes.

## Failure handling

- Unknown title or a redirect to a non-article: the issue is closed with an
  explanation and `ondemand-failed`.
- Compute or upload error: the issue is closed with the error and
  `ondemand-failed`; the user can resubmit.
- If the worker dies mid-claim, the Actions fallback or the next worker start
  takes over after the stale-claim timeout.
- If GitHub or Hugging Face is temporarily unavailable, the request stays
  queued; the worker retries on its next poll.

## Security notes

- The worker only executes a fixed command (`wtb gen`) with a title that has
  been resolved against the graph.  Issue bodies are never executed.
- Titles are limited to 200 characters, control characters are rejected, and
  only namespace-0 articles resolve.
- The GitHub issue author is the rate-limit identity.  Creating issues requires
  a GitHub account; the queue is public and auditable.
- No article text or links are stored in the repository; only derived tables
  and metadata reach the Hugging Face dataset.
