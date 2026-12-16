#!/usr/bin/env python3
"""Process on-demand ending requests from GitHub issues.

The GitHub issue tracker is the queue.  This worker is the fast path: it runs
on the machine that already has ``graph/`` and ``wtb``, so a table takes a few
seconds instead of a few minutes.  The same script runs in GitHub Actions as a
fallback when the local worker's heartbeat is stale.

Examples
--------
    # long-running service (systemd user unit)
    python3 scripts/ondemand_worker.py --loop

    # one Actions-style drain, then exit
    python3 scripts/ondemand_worker.py --drain --max-seconds 2100 --no-heartbeat

    # manual request without an issue
    python3 scripts/ondemand_worker.py --ending "Sourdough"

    # decide whether Actions should take over
    python3 scripts/ondemand_worker.py --check-worker
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

# Import the sibling helper modules whether this file is run directly or from
# another directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))

import ondemand_index as oi  # noqa: E402
import ondemand_publish as publish_mod  # noqa: E402
import ondemand_queue as q  # noqa: E402

WORKER_VARIABLES = {"en": "ONDEMAND_WORKER", "pl": "ONDEMAND_WORKER_PL"}
WIKI_NAMES = {"en": "English", "pl": "Polish"}
DEFAULT_REPO = "micpilar/wikipedia-speedrun-tablebases"
DEFAULT_DATASET = "micpilar/wikipedia-speedrun-tablebases"
DEFAULT_SITE = "https://micpilar.github.io/wikipedia-speedrun-tablebases"
ALIVE_SECONDS = 180


class InvalidTitle(Exception):
    """The requested title is not a namespace-0 article in this snapshot."""


class RetryLater(Exception):
    """A transient GitHub/Hugging Face error; keep the issue queued."""


def utc_stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def log(message: str) -> None:
    print(f"{utc_stamp()} {message}", flush=True)


def parse_meta(path: Path) -> dict[str, str]:
    meta: dict[str, str] = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            key, _, value = line.partition(" ")
            if key:
                meta[key.strip()] = value.strip()
    return meta


def probe_url(site: str, title: str, start: str = "", wiki: str = "en") -> str:
    query = "?wiki=pl" if wiki == "pl" else ""
    url = f"{site}/{query}#/probe?end={quote(title, safe='')}"
    if start:
        url += f"&start={quote(start, safe='')}"
    if wiki != "en":
        url += f"&scope={quote(wiki, safe='')}"
    return url


class Worker:
    def __init__(self, args: argparse.Namespace):
        self.args = args
        self.repo = args.repo
        self.dataset = args.dataset
        self.site = args.site.rstrip("/")
        self.wiki = getattr(args, "wiki", "en")
        if self.wiki not in WORKER_VARIABLES:
            raise SystemExit(f"ondemand_worker: unknown wiki: {self.wiki}")
        self.wiki_name = WIKI_NAMES[self.wiki]
        self.heartbeat_variable = WORKER_VARIABLES[self.wiki]
        self.graph = Path(args.graph).resolve()
        self.wtb = Path(args.wtb).resolve()
        self.poll = max(1, args.poll)
        self.cooldown = max(0, args.cooldown)
        self.max_open = max(1, args.max_open)
        self.stale_claim = max(60, args.stale_claim)
        self.threads = max(1, args.threads)
        self.queue_len = 0
        self.last_title = ""
        self.last_seconds = 0.0
        self._last_heartbeat = 0.0
        self._heartbeat_warned = False
        self.deadline: float | None = None

        self.cleanup_stale_temp_dirs()
        if not self.wtb.is_file():
            raise SystemExit(f"ondemand_worker: missing wtb binary: {self.wtb}")
        if not (self.graph / "meta.txt").is_file():
            raise SystemExit(f"ondemand_worker: missing graph: {self.graph}")

    # ---------------------------------------------------------------- heartbeat
    def worker_state(self, state: str) -> dict:
        return {
            "version": 1,
            "seen": utc_stamp(),
            "wiki": self.wiki,
            "state": state,
            "queue": self.queue_len,
            "host": socket.gethostname(),
            "pid": os.getpid(),
            "last_title": self.last_title,
            "last_seconds": round(self.last_seconds, 2),
        }

    def heartbeat(self, state: str = "online", force: bool = False) -> None:
        if self.args.no_heartbeat:
            return
        now = time.monotonic()
        if not force and now - self._last_heartbeat < 60:
            return
        payload = json.dumps(self.worker_state(state), ensure_ascii=False)
        ok = q.set_variable(self.repo, self.heartbeat_variable, payload)
        self._last_heartbeat = now
        if not ok and not self._heartbeat_warned:
            log("warning: cannot update the worker heartbeat variable")
            self._heartbeat_warned = True

    # ------------------------------------------------------------------ helpers
    def dump_date(self) -> str:
        meta = parse_meta(self.graph / "meta.txt")
        dump = meta.get("dump_date", "")
        if not dump:
            raise RuntimeError(f"{self.graph / 'meta.txt'} has no dump_date")
        return dump

    def resolve_title(self, title: str) -> tuple[int, str] | None:
        """Return ``(node id, canonical title)`` or None for an unknown title."""
        if not q.valid_title(title):
            return None
        with tempfile.TemporaryDirectory(prefix="wtb-resolve-") as td:
            endings = Path(td) / "endings.txt"
            endings.write_text(title + "\n", encoding="utf-8")
            cmd = [
                str(self.wtb),
                "gen",
                "--graph",
                str(self.graph),
                "--endings",
                str(endings),
                "--dry-run",
            ]
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
        if proc.returncode != 0:
            raise RuntimeError(proc.stderr.strip() or "wtb gen --dry-run failed")
        for line in proc.stdout.splitlines():
            if not line.strip():
                continue
            idx, _, canonical = line.partition("\t")
            try:
                return int(idx), canonical.strip()
            except ValueError as exc:
                raise RuntimeError(f"unexpected wtb gen output: {line!r}") from exc
        return None

    def fetch_index(self) -> dict:
        try:
            return publish_mod.read_index(self.dataset, wiki=self.wiki)
        except Exception as exc:
            raise RetryLater(
                f"cannot read {publish_mod.index_path(self.wiki)}: {exc}"
            ) from exc

    def existing(self, index: dict, title: str, idx: int, dump_date: str) -> dict | None:
        entry = oi.find_entry(index, title, dump_date)
        if entry:
            return entry
        for candidate in index.get("endings", []):
            if str(candidate.get("dump_date") or "") != str(dump_date):
                continue
            if int(candidate.get("idx", -1)) == idx:
                return candidate
        return None

    def is_skippable(self, req: dict) -> bool:
        labels = set(req.get("label_names") or ())
        if q.DONE_LABEL in labels or q.FAILED_LABEL in labels:
            return True
        multi = bool(req.get("multi"))
        if multi:
            if (
                q.part_label("done", self.wiki) in labels
                or q.part_label("failed", self.wiki) in labels
            ):
                return True
            claim = q.part_label("processing", self.wiki)
        else:
            claim = q.PROCESSING_LABEL
        if claim not in labels:
            return False
        try:
            age = (q.now_utc() - q.parse_time(req["updatedAt"])).total_seconds()
        except Exception:
            age = 0
        if age < self.stale_claim:
            return True
        # Re-read the issue before stealing a claim: the list snapshot may be
        # stale, and another worker may have finished or refreshed it.
        try:
            current_labels, current_state = q.issue_state(self.repo, int(req["number"]))
        except Exception as exc:
            log(f"#{req['number']}: cannot verify stale claim: {exc}")
            return True
        if current_state.upper() == "CLOSED" or claim not in current_labels:
            return True
        log(f"taking over stale claim {claim} on #{req['number']} ({int(age)}s old)")
        q.remove_label(self.repo, int(req["number"]), claim)
        req["label_names"].discard(claim)
        return False

    # ------------------------------------------------------------------- compute
    @staticmethod
    def cleanup_stale_temp_dirs(max_age: float = 3600.0) -> None:
        """Remove temporary directories left behind by a killed worker."""
        tmp = Path(tempfile.gettempdir())
        cutoff = time.time() - max_age
        for pattern in ("wtb-ondemand-*", "wtb-publish-*", "wtb-resolve-*"):
            try:
                candidates = list(tmp.glob(pattern))
            except OSError:
                continue
            for path in candidates:
                try:
                    if path.is_dir() and path.stat().st_mtime < cutoff:
                        shutil.rmtree(path, ignore_errors=True)
                except OSError:
                    pass

    @contextmanager
    def computed(self, title: str, dump_date: str):
        """Generate a table and yield its files inside a managed temp dir."""
        with tempfile.TemporaryDirectory(prefix="wtb-ondemand-") as td:
            endings = Path(td) / "endings.txt"
            out = Path(td) / "out"
            endings.write_text(title + "\n", encoding="utf-8")
            cmd = [
                str(self.wtb),
                "gen",
                "--graph",
                str(self.graph),
                "--endings",
                str(endings),
                "--out",
                str(out),
                "--threads",
                str(self.threads),
                "--date",
                dump_date,
                "--force",
            ]
            timeout = 600.0
            if self.deadline is not None:
                remaining = self.deadline - time.monotonic()
                if remaining <= 5:
                    raise RetryLater("time budget reached before compute")
                timeout = min(timeout, remaining)
            started = time.monotonic()
            try:
                proc = subprocess.run(
                    cmd, capture_output=True, text=True, timeout=timeout
                )
            except subprocess.TimeoutExpired as exc:
                if self.deadline is not None and timeout < 600.0:
                    raise RetryLater("time budget reached during compute") from exc
                raise RuntimeError("wtb gen timed out") from exc
            elapsed = time.monotonic() - started
            if proc.returncode != 0:
                raise RuntimeError(proc.stderr.strip() or "wtb gen failed")
            wtds = sorted(out.glob("*/*.wtd"))
            if not wtds:
                raise InvalidTitle(title)
            wtd = wtds[0]
            meta = wtd.with_suffix(".json")
            if not meta.is_file():
                raise RuntimeError(f"missing metadata: {meta}")
            yield wtd, meta, elapsed

    def complete_part(self, req: dict, ok: bool = True) -> None:
        """Mark this wiki's work item done/failed.

        Single-wiki issues keep the original close + global label behavior.
        Combined issues record a per-wiki label and stay open until every
        requested wiki has finished (done or failed).
        """
        issue = int(req["number"])
        if req.get("multi"):
            label = q.part_label("done" if ok else "failed", self.wiki)
            q.add_label(self.repo, issue, label)
            req.setdefault("label_names", set()).add(label)
            self.finalize_multi(req)
        else:
            label = q.DONE_LABEL if ok else q.FAILED_LABEL
            try:
                q.close(self.repo, issue)
            except Exception:
                # Closing is idempotent in practice: if another worker already
                # closed the issue, treat this as success and still label it.
                try:
                    _, state = q.issue_state(self.repo, issue)
                except Exception:
                    raise
                if state.upper() != "CLOSED":
                    raise
            try:
                q.add_label(self.repo, issue, label)
            except Exception as exc:
                log(f"#{issue}: closed but could not add {label}: {exc}")

    def finalize_multi(self, req: dict) -> bool:
        """Close a combined issue once every requested wiki has finished."""
        issue = int(req["number"])
        wikis = req.get("wikis") or [self.wiki]
        try:
            labels, state = q.issue_state(self.repo, issue)
        except Exception as exc:
            log(f"#{issue}: cannot read issue labels: {exc}")
            return False
        done = [w for w in wikis if q.part_label("done", w) in labels]
        failed = [w for w in wikis if q.part_label("failed", w) in labels]
        finished = [
            w
            for w in wikis
            if q.part_label("done", w) in labels
            or q.part_label("failed", w) in labels
        ]
        if len(finished) < len(wikis):
            return False
        if state.upper() == "CLOSED":
            return True
        global_label = q.FAILED_LABEL if failed else q.DONE_LABEL
        if q.DONE_LABEL not in labels and q.FAILED_LABEL not in labels:
            q.add_label(self.repo, issue, global_label)
        try:
            q.close(self.repo, issue)
        except Exception:
            # The other worker may have closed it between our label read and
            # our close.  Only report failure if the issue is still open.
            try:
                _, current_state = q.issue_state(self.repo, issue)
            except Exception:
                raise
            if current_state.upper() != "CLOSED":
                raise
        log(
            f"#{issue}: finished combined request "
            f"(done={','.join(done) or 'none'}, failed={','.join(failed) or 'none'})"
        )
        return True

    def reconcile_multi(self, requests: list[dict]) -> None:
        """Close combined issues whose last worker finished but did not close."""
        seen: set[int] = set()
        for req in requests:
            if not req.get("multi"):
                continue
            issue = int(req["number"])
            if issue in seen:
                continue
            seen.add(issue)
            wikis = req.get("wikis") or []
            labels = set(req.get("label_names") or ())
            if not wikis:
                continue
            if all(
                q.part_label("done", w) in labels
                or q.part_label("failed", w) in labels
                for w in wikis
            ):
                try:
                    self.finalize_multi(req)
                except Exception as exc:
                    log(f"#{issue}: cannot finalize combined request: {exc}")

    def finish_published(self, req: dict) -> None:
        """Finalize a successfully published request without ever marking it failed."""
        try:
            self.complete_part(req, True)
        except Exception as exc:
            # The table is already published; leave the issue open so the next
            # poll sees the existing index entry and retries finalization.
            raise RetryLater(f"finalization failed: {exc}") from exc

    def process_claimed(self, req: dict) -> None:
        issue = int(req["number"])
        requested = req["ending"]
        dump_date = self.dump_date()
        resolved = self.resolve_title(requested)
        if resolved is None:
            raise InvalidTitle(requested)
        idx, canonical = resolved

        index = self.fetch_index()
        found = self.existing(index, canonical, idx, dump_date)
        if found:
            url = probe_url(
                self.site, found["title"], req.get("start_title", ""), self.wiki
            )
            try:
                q.comment(
                    self.repo,
                    issue,
                    f"This ending already has a table: {url}",
                )
            except Exception as exc:
                log(f"#{issue}: could not comment: {exc}")
            self.finish_published(req)
            log(f"#{issue}: already indexed as {found['title']} (node {found['idx']})")
            return

        started = time.monotonic()
        with self.computed(canonical, dump_date) as (wtd, meta, bfs_seconds):
            try:
                entry, created = publish_mod.publish(
                    self.dataset,
                    str(wtd),
                    str(meta),
                    req.get("request_id") or f"issue-{issue}",
                    str(issue),
                    requested,
                    dump_date,
                    wiki=self.wiki,
                )
            except Exception as exc:
                if publish_mod.is_retryable(exc):
                    raise RetryLater(f"publish failed: {exc}") from exc
                raise
            elapsed = time.monotonic() - started
        self.last_title = entry["title"]
        self.last_seconds = elapsed
        url = probe_url(
            self.site, entry["title"], req.get("start_title", ""), self.wiki
        )
        lines = [
            f"Computed the table for **{entry['title']}** in {elapsed:.1f}s "
            f"({bfs_seconds:.1f}s BFS, node {entry['idx']}).",
            f"Open it here: {url}",
        ]
        if canonical.casefold() != requested.casefold():
            lines.append(f"Requested as **{requested}**; the table uses the canonical article title.")
        if not created:
            lines.append("Another worker had already indexed this ending, so that entry was kept.")
        try:
            q.comment(self.repo, issue, "\n\n".join(lines))
        except Exception as exc:
            log(f"#{issue}: published but could not comment: {exc}")
        self.finish_published(req)
        log(f"#{issue}: published {entry['title']} (node {entry['idx']}) in {elapsed:.1f}s")

    def process_request(self, req: dict) -> str:
        issue = int(req["number"])
        if self.is_skippable(req):
            return "skip"

        # Claim before the slower checks so a concurrent fallback job leaves it
        # alone.  The label is also the stale-claim marker.  Combined requests
        # use a per-wiki claim so the two wiki workers can run in parallel.
        multi = bool(req.get("multi"))
        if multi:
            claim_label = q.part_label("processing", self.wiki)
            q.add_label(self.repo, issue, claim_label)
            q.add_label(self.repo, issue, q.PROCESSING_LABEL)
            req.setdefault("label_names", set()).update(
                {claim_label, q.PROCESSING_LABEL}
            )
        else:
            claim_label = q.PROCESSING_LABEL
            q.add_label(self.repo, issue, q.PROCESSING_LABEL)
            req.setdefault("label_names", set()).add(q.PROCESSING_LABEL)
        status = "done"
        try:
            try:
                rate = q.rate_check(
                    self.repo,
                    req.get("author_login", ""),
                    issue,
                    req["createdAt"],
                    cooldown=self.cooldown,
                    max_open=self.max_open,
                )
            except Exception as exc:
                raise RetryLater(f"rate check failed: {exc}") from exc
            if not rate.get("allow"):
                reason = rate.get("reason")
                if reason == "cooldown":
                    wait = float(min(int(rate.get("wait_seconds") or 0), self.cooldown))
                    remaining = self.remaining_budget()
                    if remaining is not None:
                        if remaining <= 0:
                            raise RetryLater("time budget reached during cooldown")
                        wait = min(wait, remaining)
                    log(f"#{issue}: cooldown, waiting {wait:g}s")
                    if wait > 0:
                        time.sleep(wait)
                    remaining = self.remaining_budget()
                    if remaining is not None and remaining <= 0:
                        raise RetryLater("time budget reached during cooldown")
                elif reason == "too_many_open":
                    q.comment(
                        self.repo,
                        issue,
                        f"You already have {rate.get('open_count', 0)} open requests "
                        f"(limit {self.max_open}). Please wait for one to finish and resubmit.",
                    )
                    self.complete_part(req, False)
                    log(f"#{issue}: too many open requests")
                    return "done"
                elif reason == "missing_author":
                    q.comment(self.repo, issue, "Could not identify the requesting GitHub account.")
                    self.complete_part(req, False)
                    return "done"
                else:
                    raise RetryLater(rate.get("error") or f"rate check failed: {reason}")
            self.process_claimed(req)
        except RetryLater as exc:
            log(f"#{issue}: will retry: {exc}")
            status = "retry"
        except InvalidTitle:
            q.comment(
                self.repo,
                issue,
                f"**{req['ending']}** is not a namespace-0 {self.wiki_name} Wikipedia article "
                f"in the current snapshot. Check the spelling and try the exact article title.",
            )
            self.complete_part(req, False)
            log(f"#{issue}: invalid title {req['ending']!r}")
        except Exception as exc:
            log(f"#{issue}: failed: {exc}")
            try:
                q.comment(
                    self.repo,
                    issue,
                    f"The on-demand computation failed: `{exc}`\n\n"
                    f"Please resubmit the request in a moment.",
                )
                self.complete_part(req, False)
            except Exception as comment_exc:
                log(f"#{issue}: could not report failure: {comment_exc}")
                status = "retry"
        finally:
            if multi:
                q.remove_label(self.repo, issue, claim_label)
                req.setdefault("label_names", set()).discard(claim_label)
                try:
                    labels, _ = q.issue_state(self.repo, issue)
                    if q.PROCESSING_LABEL in labels and not any(
                        q.part_label("processing", wiki) in labels
                        for wiki in q.WIKIS
                    ):
                        q.remove_label(self.repo, issue, q.PROCESSING_LABEL)
                except Exception as exc:
                    log(f"#{issue}: cannot refresh processing label: {exc}")
            else:
                q.remove_label(self.repo, issue, q.PROCESSING_LABEL)
        return status

    # -------------------------------------------------------------------- modes
    def run_manual(self, ending: str) -> int:
        request_id = self.args.request_id or f"manual-{int(time.time())}"
        dump_date = self.dump_date()
        resolved = self.resolve_title(ending)
        if resolved is None:
            log(f"not an article in this snapshot: {ending!r}")
            return 1
        idx, canonical = resolved
        index = self.fetch_index()
        found = self.existing(index, canonical, idx, dump_date)
        if found:
            print(
                json.dumps(
                    {
                        "entry": found,
                        "created": False,
                        "url": probe_url(
                            self.site, found["title"], wiki=self.wiki
                        ),
                    },
                    ensure_ascii=False,
                )
            )
            return 0
        started = time.monotonic()
        with self.computed(canonical, dump_date) as (wtd, meta, bfs_seconds):
            if self.args.dry_run:
                entry = oi.make_entry(
                    str(wtd), str(meta), request_id, "", ending, self.wiki
                )
                print(
                    json.dumps(
                        {
                            "entry": entry,
                            "created": False,
                            "dry_run": True,
                            "bfs_seconds": round(bfs_seconds, 2),
                            "seconds": round(time.monotonic() - started, 2),
                            "url": probe_url(
                                self.site, entry["title"], wiki=self.wiki
                            ),
                        },
                        ensure_ascii=False,
                    )
                )
                return 0
            entry, created = publish_mod.publish(
                self.dataset,
                str(wtd),
                str(meta),
                request_id,
                "",
                ending,
                dump_date,
                wiki=self.wiki,
            )
            elapsed = time.monotonic() - started
        self.last_title = entry["title"]
        self.last_seconds = elapsed
        print(
            json.dumps(
                {
                    "entry": entry,
                    "created": created,
                    "bfs_seconds": round(bfs_seconds, 2),
                    "seconds": round(elapsed, 2),
                    "url": probe_url(
                        self.site, entry["title"], wiki=self.wiki
                    ),
                },
                ensure_ascii=False,
            )
        )
        return 0

    def remaining_budget(self) -> float | None:
        if self.deadline is None:
            return None
        return self.deadline - time.monotonic()

    def sleep_within_budget(self, seconds: float) -> bool:
        """Sleep up to the remaining budget; return False if it is exhausted."""
        remaining = self.remaining_budget()
        if remaining is not None:
            if remaining <= 0:
                return False
            seconds = min(seconds, remaining)
        if seconds > 0:
            time.sleep(seconds)
        return self.remaining_budget() is None or self.remaining_budget() > 0

    def run(self) -> int:
        q.ensure_labels(self.repo)
        self.heartbeat(force=True)
        started = time.monotonic()
        self.deadline = (
            started + self.args.max_seconds if self.args.max_seconds else None
        )
        try:
            while True:
                remaining = self.remaining_budget()
                if remaining is not None and remaining <= 0:
                    log("time budget reached")
                    break
                self.heartbeat()
                try:
                    all_requests = q.list_open_requests(self.repo)
                    self.reconcile_multi(all_requests)
                    requests = [
                        r for r in all_requests if r.get("wiki") == self.wiki
                    ]
                except Exception as exc:
                    log(f"cannot list requests: {exc}")
                    if not self.args.loop:
                        return 1
                    if not self.sleep_within_budget(self.poll):
                        log("time budget reached")
                        break
                    continue
                self.queue_len = len(requests)
                eligible = [r for r in requests if not self.is_skippable(r)]
                if not eligible:
                    if self.args.loop:
                        if not self.sleep_within_budget(self.poll):
                            log("time budget reached")
                            break
                        continue
                    break
                remaining = self.remaining_budget()
                if remaining is not None and remaining <= 0:
                    log("time budget reached")
                    break
                try:
                    status = self.process_request(eligible[0])
                except Exception as exc:
                    log(f"worker error: {exc}")
                    status = "retry"
                if status == "retry":
                    if not self.args.loop:
                        # In Actions, give a transient GitHub/HF error a
                        # chance to clear before the next request.
                        delay = min(30, max(self.poll, 5))
                    else:
                        delay = self.poll
                    if not self.sleep_within_budget(delay):
                        log("time budget reached")
                        break
        finally:
            self.deadline = None
            self.heartbeat(state="offline", force=True)
        return 0


def check_worker(args: argparse.Namespace) -> int:
    env_name = "WTB_WORKER_JSON_PL" if args.wiki == "pl" else "WTB_WORKER_JSON"
    raw = os.environ.get(env_name, "")
    force = os.environ.get("WTB_FORCE_FALLBACK", "").lower() in ("1", "true", "yes")
    state = "unknown"
    age = 10**9
    if raw:
        try:
            data = json.loads(raw)
            state = str(data.get("state", "unknown"))
            seen = data.get("seen", "")
            if seen:
                age = (q.now_utc() - q.parse_time(seen)).total_seconds()
        except Exception:
            state = "invalid"
    alive = (not force) and state == "online" and age <= args.alive_seconds
    print(f"alive={'true' if alive else 'false'}")
    print(f"age={int(age)}")
    print(f"state={state}")
    return 0


def heartbeat_offline(args: argparse.Namespace) -> int:
    wiki = getattr(args, "wiki", "en")
    payload = json.dumps(
        {
            "version": 1,
            "seen": utc_stamp(),
            "wiki": wiki,
            "state": "offline",
            "queue": 0,
            "host": socket.gethostname(),
            "pid": os.getpid(),
        },
        ensure_ascii=False,
    )
    return (
        0
        if q.set_variable(args.repo, WORKER_VARIABLES[wiki], payload)
        else 1
    )


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--repo", default=DEFAULT_REPO)
    p.add_argument("--dataset", default=DEFAULT_DATASET)
    p.add_argument("--site", default=DEFAULT_SITE)
    p.add_argument("--wiki", default="en", choices=["en", "pl"])
    p.add_argument("--graph", default="")
    p.add_argument("--wtb", default="./wtb")
    p.add_argument("--poll", type=int, default=5)
    p.add_argument("--cooldown", type=int, default=10)
    p.add_argument("--max-open", type=int, default=3)
    p.add_argument("--stale-claim", type=int, default=900)
    p.add_argument("--threads", type=int, default=1)
    p.add_argument("--loop", action="store_true", help="run forever (service mode)")
    p.add_argument("--drain", action="store_true", help="process the queue, then exit")
    p.add_argument("--max-seconds", type=int, default=0, help="stop after this many seconds")
    p.add_argument("--ending", default="", help="process one title without an issue")
    p.add_argument("--request-id", default="")
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--no-heartbeat", action="store_true")
    p.add_argument("--check-worker", action="store_true")
    p.add_argument("--heartbeat-offline", action="store_true")
    p.add_argument("--alive-seconds", type=int, default=ALIVE_SECONDS)
    return p


def main() -> int:
    args = build_parser().parse_args()
    if not args.graph:
        args.graph = "pl/graph" if args.wiki == "pl" else "graph"
    if args.check_worker:
        return check_worker(args)
    if args.heartbeat_offline:
        return heartbeat_offline(args)
    if args.ending:
        return Worker(args).run_manual(args.ending)
    if not args.loop and not args.drain:
        args.drain = True
    return Worker(args).run()


if __name__ == "__main__":
    raise SystemExit(main())
