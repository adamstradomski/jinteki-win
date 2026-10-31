"""Copies the run logs (`logs/<day>/<start>-<command>.jsonl.gz`) from a store to a local directory,
unzipped, for reading or for the log viewer (`market-research/log-viewer/`).

Each log lands at `<out>/<day>/<start>-<command>.jsonl`. The ETag of every copied object is kept in
`<out>/.etags.json`, so a later pull fetches only new logs and logs that changed since (a backfill
replaces its log after every phase).
"""

from __future__ import annotations

import json
import os
import re
import zlib
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import TYPE_CHECKING

from market_research.logs import LOG_PREFIX

if TYPE_CHECKING:
    from market_research.storage import ObjectInfo, ObjectStore

ETAGS_FILE = ".etags.json"
# A log larger than this unzipped is refused rather than written (a full backfill's is a few MB).
MAX_UNZIPPED_BYTES = 512 * 1024 * 1024

_LOG_KEY = re.compile(
    r"\Alogs/(?P<day>[0-9]{4}-[0-9]{2}-[0-9]{2})/(?P<name>(?P=day)T[0-9]{6}Z-(?P<command>[a-z0-9-]+))\.jsonl\.gz\Z"
)


class LogTooLarge(ValueError):
    """The log unzips to more than the limit."""


@dataclass(frozen=True)
class LogKey:
    key: str
    day: date
    name: str
    command: str

    @property
    def relpath(self) -> str:
        return f"{self.day.isoformat()}/{self.name}.jsonl"


def parse_key(key: str) -> LogKey | None:
    """The parts of a run log key, or None for any other key (it is never written locally)."""
    m = _LOG_KEY.fullmatch(key)
    if m is None:
        return None
    try:
        day = date.fromisoformat(m["day"])
    except ValueError:
        return None
    return LogKey(key, day, m["name"], m["command"])


@dataclass
class PullReport:
    downloaded: list[str] = field(default_factory=list)
    unchanged: list[str] = field(default_factory=list)
    failed: list[tuple[str, str]] = field(default_factory=list)
    ignored: list[str] = field(default_factory=list)


def gunzip(body: bytes, limit: int = MAX_UNZIPPED_BYTES) -> bytes:
    """Unzips `body`, refusing more than `limit` bytes of output. Raises ValueError on bad input."""
    d = zlib.decompressobj(16 + zlib.MAX_WBITS)
    try:
        out = d.decompress(body, limit + 1)
    except zlib.error as e:
        raise ValueError(f"not a gzip file: {e}") from None
    if len(out) > limit or d.unconsumed_tail:
        raise LogTooLarge(f"unzips to more than {limit} bytes")
    if not d.eof:
        raise ValueError("truncated gzip file")
    return out


def _load_etags(out: Path) -> dict[str, str]:
    p = out / ETAGS_FILE
    try:
        raw = json.loads(p.read_text("utf-8"))
    except (OSError, ValueError):
        return {}
    return {str(k): str(v) for k, v in raw.items()} if isinstance(raw, dict) else {}


def _save_etags(out: Path, etags: dict[str, str]) -> None:
    p = out / ETAGS_FILE
    tmp = p.with_name(p.name + ".tmp")
    tmp.write_text(json.dumps(etags, indent=1, sort_keys=True), "utf-8")
    os.replace(tmp, p)


def select(
    objects: list[ObjectInfo],
    *,
    since: date | None = None,
    until: date | None = None,
    command: str | None = None,
    latest: int | None = None,
) -> tuple[list[tuple[LogKey, ObjectInfo]], list[str]]:
    """The run logs to pull, oldest first, and the keys under `logs/` that are not run logs."""
    chosen: list[tuple[LogKey, ObjectInfo]] = []
    ignored: list[str] = []
    for o in objects:
        lk = parse_key(o.key)
        if lk is None:
            ignored.append(o.key)
            continue
        if since is not None and lk.day < since:
            continue
        if until is not None and lk.day > until:
            continue
        if command is not None and lk.command != command:
            continue
        chosen.append((lk, o))
    chosen.sort(key=lambda c: c[0].name)
    if latest is not None:
        chosen = chosen[-latest:] if latest > 0 else []
    return chosen, ignored


def pull(
    store: ObjectStore,
    out: Path,
    *,
    since: date | None = None,
    until: date | None = None,
    command: str | None = None,
    latest: int | None = None,
    force: bool = False,
) -> PullReport:
    """Copies the chosen run logs to `out`, unzipped. One log that fails is reported and skipped."""
    out.mkdir(parents=True, exist_ok=True)
    chosen, ignored = select(
        list(store.list(LOG_PREFIX)), since=since, until=until, command=command, latest=latest
    )
    rep = PullReport(ignored=ignored)
    etags = _load_etags(out)
    for lk, info in chosen:
        dest = out / lk.relpath
        if not force and etags.get(lk.key) == info.etag and dest.is_file():
            rep.unchanged.append(lk.relpath)
            continue
        try:
            body = store.get(lk.key)
            if body is None:
                raise ValueError("gone from the store")
            text = gunzip(body, MAX_UNZIPPED_BYTES)
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_name(dest.name + ".tmp")
            tmp.write_bytes(text)
            os.replace(tmp, dest)
        except Exception as e:  # a network, storage or zip error loses only this log
            rep.failed.append((lk.key, f"{type(e).__name__}: {e}"))
            continue
        etags[lk.key] = info.etag
        rep.downloaded.append(lk.relpath)
    _save_etags(out, etags)
    return rep
