#!/usr/bin/env python3
"""Download the reverse-only graph files for an on-demand Actions runner.

Large graph files are split into parallel HTTP range requests so a cold
Actions cache miss is not limited to one TCP stream per file.  The destination
directory only receives complete files (written to a temporary path and
renamed), and the total byte count for every file is checked before the rename.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

FILES = ("meta.txt", "all_titles.bin", "titles.bin", "pageids.bin", "reverse.bin")
USER_AGENT = "wtb-download-graph/1.0"
BUFFER_BYTES = 1024 * 1024
PROBE_TIMEOUT = 60
READ_TIMEOUT = 120
RETRIES = 6


class DownloadError(RuntimeError):
    pass


def _request(url: str, headers: dict[str, str] | None = None) -> urllib.request.Request:
    merged = {"User-Agent": USER_AGENT}
    if headers:
        merged.update(headers)
    return urllib.request.Request(url, headers=merged)


def _sleep_backoff(attempt: int) -> None:
    time.sleep(min(2**attempt, 15))


def _retryable(exc: BaseException) -> bool:
    if isinstance(exc, urllib.error.HTTPError):
        return exc.code in (408, 429) or 500 <= exc.code < 600
    return not isinstance(exc, DownloadError)


def probe_size(url: str) -> tuple[int, bool]:
    """Return ``(size, supports_ranges)`` for ``url`` using a one-byte probe."""
    last: Exception | None = None
    for attempt in range(RETRIES):
        try:
            req = _request(url, {"Range": "bytes=0-0"})
            with urllib.request.urlopen(req, timeout=PROBE_TIMEOUT) as resp:
                status = getattr(resp, "status", resp.getcode())
                content_range = resp.headers.get("Content-Range", "")
                match = re.match(r"bytes\s+\d+-\d+/(\d+)$", content_range)
                if status == 206 and match:
                    return int(match.group(1)), True
                if status == 200:
                    length = resp.headers.get("Content-Length", "")
                    if length.isdigit():
                        return int(length), False
                    raise DownloadError(
                        "server ignored Range and did not send Content-Length"
                    )
                raise DownloadError(
                    f"cannot determine size from HTTP {status} ({content_range!r})"
                )
        except Exception as exc:  # noqa: BLE001 - retry transient network errors
            if not _retryable(exc):
                raise DownloadError(f"size probe failed for {url}: {exc}") from exc
            last = exc
            if attempt + 1 < RETRIES:
                _sleep_backoff(attempt)
    raise DownloadError(f"size probe failed for {url}: {last}")


def _fetch_chunk(
    url: str, start: int, end: int, fd: int, full_size: int
) -> None:
    expected = end - start + 1
    req = _request(url, {"Range": f"bytes={start}-{end}"})
    with urllib.request.urlopen(req, timeout=READ_TIMEOUT) as resp:
        status = getattr(resp, "status", resp.getcode())
        if status == 206:
            content_range = resp.headers.get("Content-Range", "")
            match = re.match(r"bytes\s+(\d+)-(\d+)/(\d+)$", content_range)
            if match:
                got_start, got_end, got_total = (
                    int(match.group(1)),
                    int(match.group(2)),
                    int(match.group(3)),
                )
                if got_start != start or got_end != end or got_total != full_size:
                    raise DownloadError(f"unexpected Content-Range {content_range!r}")
        elif status == 200:
            # Only a full-file request may be answered with 200.
            if start != 0 or expected != full_size:
                raise DownloadError("server ignored range request")
        else:
            raise DownloadError(f"unexpected HTTP {status}")

        position = start
        while True:
            data = resp.read(BUFFER_BYTES)
            if not data:
                break
            os.pwrite(fd, data, position)
            position += len(data)
        received = position - start
        if received != expected:
            raise ConnectionError(
                f"short read: got {received} bytes, expected {expected}"
            )


def _fetch_chunk_retry(
    url: str, start: int, end: int, fd: int, full_size: int
) -> None:
    last: Exception | None = None
    for attempt in range(RETRIES):
        try:
            _fetch_chunk(url, start, end, fd, full_size)
            return
        except Exception as exc:  # noqa: BLE001 - retry transient network errors
            if not _retryable(exc):
                raise DownloadError(
                    f"range {start}-{end} failed for {url}: {exc}"
                ) from exc
            last = exc
            if attempt + 1 < RETRIES:
                _sleep_backoff(attempt)
    raise DownloadError(f"range {start}-{end} failed for {url}: {last}")


def _chunk_count(size: int, connections: int, chunk_bytes: int) -> int:
    if size <= 0 or chunk_bytes <= 0:
        return 1
    return max(1, min(connections, (size + chunk_bytes - 1) // chunk_bytes))


def download_file(
    url: str,
    dest: Path,
    size: int,
    supports_ranges: bool,
    connections: int,
    chunk_bytes: int,
) -> None:
    tmp = dest.with_name(dest.name + ".tmp")
    if size == 0:
        tmp.write_bytes(b"")
        os.replace(tmp, dest)
        return

    chunks = (
        _chunk_count(size, connections, chunk_bytes)
        if supports_ranges
        else 1
    )
    ranges: list[tuple[int, int]] = []
    base, extra = divmod(size, chunks)
    position = 0
    for i in range(chunks):
        length = base + (1 if i < extra else 0)
        if length == 0:
            continue
        ranges.append((position, position + length - 1))
        position += length

    print(
        f"downloading {dest.name} ({size / 1e6:.1f} MB, {len(ranges)} part"
        f"{'' if len(ranges) == 1 else 's'})",
        flush=True,
    )
    fd = os.open(tmp, os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o644)
    try:
        os.ftruncate(fd, size)
        if len(ranges) == 1:
            start, end = ranges[0]
            _fetch_chunk_retry(url, start, end, fd, size)
        else:
            with concurrent.futures.ThreadPoolExecutor(
                max_workers=len(ranges)
            ) as pool:
                futures = [
                    pool.submit(_fetch_chunk_retry, url, a, b, fd, size)
                    for a, b in ranges
                ]
                try:
                    for future in concurrent.futures.as_completed(futures):
                        future.result()
                except BaseException:
                    for future in futures:
                        future.cancel()
                    raise
        if os.fstat(fd).st_size != size:
            raise DownloadError(
                f"{dest.name}: size mismatch after download "
                f"({os.fstat(fd).st_size} != {size})"
            )
    except BaseException:
        os.close(fd)
        try:
            tmp.unlink()
        except OSError:
            pass
        raise
    os.close(fd)
    os.replace(tmp, dest)
    print(f"ok {dest.name} ({size / 1e6:.1f} MB)", flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True, help="base URL containing graph files")
    parser.add_argument("--out", required=True, help="destination directory")
    parser.add_argument(
        "--connections",
        type=int,
        default=6,
        help="parallel range requests per large file (default: 6)",
    )
    parser.add_argument(
        "--chunk-size",
        type=int,
        default=0,
        help="override chunk size in bytes (default: auto from total size)",
    )
    args = parser.parse_args()
    connections = max(1, args.connections)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    base = args.base.rstrip("/")

    urls = {name: f"{base}/{name}" for name in FILES}
    sizes: dict[str, tuple[int, bool]] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(FILES)) as pool:
        probes = {name: pool.submit(probe_size, urls[name]) for name in FILES}
        for name in FILES:
            sizes[name] = probes[name].result()

    total = sum(size for size, _ in sizes.values())
    chunk_bytes = args.chunk_size
    if chunk_bytes <= 0:
        # Aim for a few waves of parallel chunks across the whole graph while
        # keeping chunks at least 32 MB so small files stay single requests.
        chunk_bytes = max(32 * 1024 * 1024, total // max(1, connections * 4))
    print(
        f"graph download: {total / 1e6:.1f} MB total, chunk size "
        f"{chunk_bytes / 1e6:.1f} MB, {connections} connections",
        flush=True,
    )

    for name in FILES:
        size, supports_ranges = sizes[name]
        download_file(
            urls[name],
            out_dir / name,
            size,
            supports_ranges,
            connections,
            chunk_bytes,
        )
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except DownloadError as exc:
        print(f"download_graph: {exc}", file=sys.stderr)
        raise SystemExit(1)
