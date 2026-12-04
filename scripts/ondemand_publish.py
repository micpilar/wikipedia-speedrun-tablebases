#!/usr/bin/env python3
"""Upload one on-demand table and merge it into ``ondemand/index.json``.

The laptop worker and the GitHub Actions fallback both call this module so a
table is published exactly once and the index is updated with optimistic
concurrency.  The table files have unique names, so they can be uploaded in one
commit; the index is a shared file, so it is re-read and retried if another
writer moved the dataset head in the meantime.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time
from pathlib import Path

import ondemand_index as oi

INDEX_PATH = "ondemand/index.json"


def _prepare_hf() -> None:
    """Keep Hugging Face imports out of the check-worker path.

    ``ondemand_worker.py --check-worker`` runs before the Actions dependency
    install, so importing this module must not require ``huggingface_hub``.
    """
    from huggingface_hub.utils import disable_progress_bars

    # The worker runs under systemd; progress bars would fill the journal with
    # control characters and blob messages.
    disable_progress_bars()


def fetch_index(api: "HfApi", dataset: str, revision: str | None = None) -> dict:
    from huggingface_hub import hf_hub_download
    from huggingface_hub.errors import EntryNotFoundError

    _prepare_hf()
    try:
        path = hf_hub_download(
            repo_id=dataset,
            filename=INDEX_PATH,
            repo_type="dataset",
            revision=revision,
            force_download=True,
        )
    except EntryNotFoundError:
        return {"version": 1, "updated_utc": "", "endings": []}
    return oi.load_index(path)


def read_index(dataset: str, token: str | None = None) -> dict:
    """Read the current index without requiring a caller-created HfApi."""
    from huggingface_hub import HfApi

    api = HfApi(token=token or os.environ.get("HF_TOKEN") or None)
    return fetch_index(api, dataset)


def is_conflict(exc: Exception) -> bool:
    response = getattr(exc, "response", None)
    return getattr(response, "status_code", None) in (409, 412, 428)


def upload_table(
    api: "HfApi",
    dataset: str,
    wtd: str,
    meta: str,
    title: str,
    retries: int = 3,
) -> None:
    from huggingface_hub import CommitOperationAdd

    _prepare_hf()
    operations = [
        CommitOperationAdd(
            path_in_repo=f"ondemand/{Path(wtd).name}",
            path_or_fileobj=str(wtd),
        ),
        CommitOperationAdd(
            path_in_repo=f"ondemand/{Path(meta).name}",
            path_or_fileobj=str(meta),
        ),
    ]
    for attempt in range(retries):
        try:
            api.create_commit(
                repo_id=dataset,
                repo_type="dataset",
                operations=operations,
                commit_message=f"Add on-demand table for {title}",
            )
            return
        except Exception:
            if attempt == retries - 1:
                raise
            time.sleep(1.5 * (attempt + 1))


def merge_index(
    api: "HfApi",
    dataset: str,
    entry: dict,
    dump_date: str,
    retries: int = 8,
) -> tuple[dict, bool]:
    """Return ``(entry, created)``.

    ``created`` is false when another writer already published this ending;
    in that case the existing entry wins.
    """
    from huggingface_hub import CommitOperationAdd

    _prepare_hf()
    for attempt in range(retries):
        info = api.dataset_info(dataset)
        index = fetch_index(api, dataset, revision=info.sha)
        existing = oi.find_entry(index, entry["title"], dump_date)
        if existing:
            return existing, False

        oi.merge_entry(index, entry, dump_date)
        with tempfile.TemporaryDirectory(prefix="wtb-index-") as td:
            path = os.path.join(td, "index.json")
            oi.write_json(path, index)
            operation = CommitOperationAdd(
                path_in_repo=INDEX_PATH,
                path_or_fileobj=path,
            )
            try:
                api.create_commit(
                    repo_id=dataset,
                    repo_type="dataset",
                    operations=[operation],
                    parent_commit=info.sha,
                    commit_message=f"Index on-demand table for {entry['title']}",
                )
                return entry, True
            except Exception as exc:
                if attempt == retries - 1 or not is_conflict(exc):
                    raise
                time.sleep(min(1.0 + attempt, 6.0))
    raise RuntimeError("could not update ondemand/index.json")


def publish(
    dataset: str,
    wtd: str,
    meta: str,
    request_id: str,
    issue: str = "",
    requested_title: str = "",
    dump_date: str = "",
    token: str | None = None,
) -> tuple[dict, bool]:
    from huggingface_hub import HfApi

    entry = oi.make_entry(wtd, meta, request_id, issue, requested_title)
    if not dump_date:
        dump_date = str(entry.get("dump_date") or "")
    api = HfApi(token=token or os.environ.get("HF_TOKEN") or None)
    upload_table(api, dataset, wtd, meta, entry["title"])
    return merge_index(api, dataset, entry, dump_date)


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--dataset", required=True)
    p.add_argument("--wtd", required=True)
    p.add_argument("--json", required=True, dest="meta")
    p.add_argument("--request-id", required=True)
    p.add_argument("--issue", default="")
    p.add_argument("--requested-title", default="")
    p.add_argument("--dump-date", default="")
    p.add_argument("--dry-run", action="store_true")
    args = p.parse_args()

    try:
        entry = oi.make_entry(
            args.wtd,
            args.meta,
            args.request_id,
            args.issue,
            args.requested_title,
        )
        if args.dry_run:
            print(json.dumps({"entry": entry, "created": False, "dry_run": True}, ensure_ascii=False))
            return 0
        entry, created = publish(
            args.dataset,
            args.wtd,
            args.meta,
            args.request_id,
            args.issue,
            args.requested_title,
            args.dump_date,
        )
        print(json.dumps({"entry": entry, "created": created}, ensure_ascii=False))
        return 0
    except Exception as exc:
        print(f"ondemand_publish: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
