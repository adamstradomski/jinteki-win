from __future__ import annotations

import gzip
import json
from datetime import date

import pytest
from typer.testing import CliRunner

from market_research import log_pull
from market_research.cli import app
from market_research.log_pull import ETAGS_FILE, LogTooLarge, gunzip, parse_key, pull, select
from market_research.storage import LocalObjectStore, ObjectInfo

KEY = "logs/2026-09-27/2026-09-27T040000Z-run-all.jsonl.gz"
LINES = b'{"event":"run_log","level":"info"}\n{"event":"run_summary","level":"info"}\n'


def put_log(store: LocalObjectStore, key: str = KEY, body: bytes = LINES) -> None:
    store.put(key, gzip.compress(body, mtime=0), content_type="application/gzip")


def info(key: str) -> ObjectInfo:
    return ObjectInfo(key, "etag", 1)


# --- parse_key ---


def test_a_run_log_key_is_split_into_its_parts():
    lk = parse_key(KEY)
    assert lk is not None
    assert (lk.day, lk.name, lk.command) == (date(2026, 9, 27), "2026-09-27T040000Z-run-all", "run-all")
    assert lk.relpath == "2026-09-27/2026-09-27T040000Z-run-all.jsonl"


@pytest.mark.parametrize(
    "key",
    [
        KEY + "\n",  # trailing newline
        "logs/2026-09-27/2026-09-27T04٠000Z-run-all.jsonl.gz",  # Arabic-Indic digit
        "logs/2026-02-30/2026-02-30T040000Z-run-all.jsonl.gz",  # impossible date
        "logs/2026-09-27/2026-09-28T040000Z-run-all.jsonl.gz",  # name's day differs from the folder's
        "logs/2026-09-27/2026-09-27T040000Z-Run-All.jsonl.gz",  # not a command name
        "logs/2026-09-27/../2026-09-27T040000Z-run-all.jsonl.gz",  # path traversal
        "logs/2026-09-27/2026-09-27T040000Z-run-all.jsonl",  # not gzipped
        "logs/2026-09-27/sub/2026-09-27T040000Z-run-all.jsonl.gz",  # nested folder
    ],
)
def test_other_keys_are_not_run_logs(key):
    assert parse_key(key) is None


# --- gunzip ---


def test_gunzip_accepts_output_exactly_at_the_limit():
    assert gunzip(gzip.compress(b"x" * 10), limit=10) == b"x" * 10


def test_gunzip_refuses_output_one_over_the_limit():
    with pytest.raises(LogTooLarge):
        gunzip(gzip.compress(b"x" * 11), limit=10)


def test_gunzip_refuses_a_non_gzip_body_with_value_error():
    with pytest.raises(ValueError, match="not a gzip file"):
        gunzip(b"plain text")


def test_gunzip_refuses_a_truncated_body():
    with pytest.raises(ValueError, match="truncated"):
        gunzip(gzip.compress(LINES)[:-8])


def test_gunzip_of_an_empty_log_is_empty():
    assert gunzip(gzip.compress(b"")) == b""


# --- select ---

DAYS = [
    "logs/2026-09-26/2026-09-26T040000Z-run-all.jsonl.gz",
    "logs/2026-09-27/2026-09-27T040000Z-run-all.jsonl.gz",
    "logs/2026-09-27/2026-09-27T120000Z-backfill.jsonl.gz",
    "logs/2026-09-28/2026-09-28T040000Z-run-all.jsonl.gz",
]


def names(chosen) -> list[str]:
    return [lk.name for lk, _ in chosen]


def test_since_includes_its_own_day_and_excludes_the_day_before():
    chosen, _ = select([info(k) for k in DAYS], since=date(2026, 9, 27))
    assert names(chosen) == [
        "2026-09-27T040000Z-run-all",
        "2026-09-27T120000Z-backfill",
        "2026-09-28T040000Z-run-all",
    ]


def test_until_includes_its_own_day_and_excludes_the_day_after():
    chosen, _ = select([info(k) for k in DAYS], until=date(2026, 9, 27))
    assert names(chosen)[-1] == "2026-09-27T120000Z-backfill" and len(chosen) == 3


def test_command_keeps_only_that_command():
    chosen, _ = select([info(k) for k in DAYS], command="backfill")
    assert names(chosen) == ["2026-09-27T120000Z-backfill"]


def test_latest_keeps_the_newest_runs_oldest_first():
    chosen, _ = select([info(k) for k in reversed(DAYS)], latest=2)
    assert names(chosen) == ["2026-09-27T120000Z-backfill", "2026-09-28T040000Z-run-all"]


def test_latest_applies_after_the_other_filters():
    chosen, _ = select([info(k) for k in DAYS], command="run-all", latest=1)
    assert names(chosen) == ["2026-09-28T040000Z-run-all"]


def test_latest_zero_keeps_nothing():
    chosen, _ = select([info(k) for k in DAYS], latest=0)
    assert chosen == []


def test_keys_that_are_not_run_logs_are_reported_as_ignored():
    chosen, ignored = select([info("logs/readme.txt"), info(KEY)])
    assert ignored == ["logs/readme.txt"] and len(chosen) == 1


# --- pull ---


@pytest.fixture
def store(tmp_path):
    return LocalObjectStore(tmp_path / "bucket")


@pytest.fixture
def out(tmp_path):
    return tmp_path / "out"


def test_pull_writes_each_log_unzipped_under_its_day(store, out):
    put_log(store)
    rep = pull(store, out)
    assert rep.downloaded == ["2026-09-27/2026-09-27T040000Z-run-all.jsonl"]
    assert (out / rep.downloaded[0]).read_bytes() == LINES


def test_a_second_pull_skips_an_unchanged_log(store, out):
    put_log(store)
    pull(store, out)
    rep = pull(store, out)
    assert rep.downloaded == [] and rep.unchanged == ["2026-09-27/2026-09-27T040000Z-run-all.jsonl"]


def test_a_log_replaced_in_the_store_is_downloaded_again(store, out):
    put_log(store)
    pull(store, out)
    put_log(store, body=LINES + b'{"event":"later"}\n')
    rep = pull(store, out)
    assert len(rep.downloaded) == 1
    assert (out / rep.downloaded[0]).read_bytes().endswith(b'{"event":"later"}\n')


def test_force_downloads_an_unchanged_log_again(store, out):
    put_log(store)
    pull(store, out)
    assert len(pull(store, out, force=True).downloaded) == 1


def test_a_log_deleted_locally_is_downloaded_again(store, out):
    put_log(store)
    (out / pull(store, out).downloaded[0]).unlink()
    assert len(pull(store, out).downloaded) == 1


def test_one_corrupt_log_fails_alone(store, out):
    bad = "logs/2026-09-28/2026-09-28T040000Z-run-all.jsonl.gz"
    put_log(store)
    store.put(bad, b"not gzip", content_type="application/gzip")
    rep = pull(store, out)
    assert rep.downloaded == ["2026-09-27/2026-09-27T040000Z-run-all.jsonl"]
    assert [k for k, _ in rep.failed] == [bad] and rep.failed[0][1].startswith("ValueError: not a gzip file")
    assert not (out / "2026-09-28").exists()
    assert bad not in json.loads((out / ETAGS_FILE).read_text("utf-8"))


def test_a_log_larger_than_the_limit_is_refused(store, out, monkeypatch):
    monkeypatch.setattr(log_pull, "MAX_UNZIPPED_BYTES", 10)
    put_log(store)
    rep = pull(store, out)
    assert rep.failed[0][1].startswith("LogTooLarge") and rep.downloaded == []


class FlakyStore(LocalObjectStore):
    def get(self, key):
        if key == KEY:
            raise ConnectionError("reset by peer")
        return super().get(key)


def test_a_failed_download_is_reported_and_the_rest_continue(tmp_path, out):
    flaky = FlakyStore(tmp_path / "bucket")
    other = "logs/2026-09-28/2026-09-28T040000Z-run-all.jsonl.gz"
    put_log(flaky)
    put_log(flaky, other)
    rep = pull(flaky, out)
    assert rep.failed == [(KEY, "ConnectionError: reset by peer")]
    assert rep.downloaded == ["2026-09-28/2026-09-28T040000Z-run-all.jsonl"]


def test_keys_that_are_not_run_logs_are_never_written(store, out):
    store.put("logs/notes.txt", b"x", content_type="text/plain")
    rep = pull(store, out)
    assert rep.ignored == ["logs/notes.txt"]
    assert [p.name for p in out.iterdir()] == [ETAGS_FILE]


@pytest.mark.parametrize("content", ["not json", "[1, 2]", ""])
def test_an_unreadable_etag_file_means_download_everything(store, out, content):
    put_log(store)
    pull(store, out)
    (out / ETAGS_FILE).write_text(content, "utf-8")
    assert len(pull(store, out).downloaded) == 1


# --- CLI ---


def run_cli(tmp_path, monkeypatch, *args):
    monkeypatch.setenv("MR_LOCAL_STORE", str(tmp_path / "stores"))
    return CliRunner().invoke(app, ["logs", "pull", "--out", str(tmp_path / "out"), *args])


def test_cli_pulls_from_the_canonical_store_and_exits_0(tmp_path, monkeypatch):
    put_log(LocalObjectStore(tmp_path / "stores" / "mr-canonical"))
    r = run_cli(tmp_path, monkeypatch)
    assert r.exit_code == 0, r.output
    assert "1 downloaded, 0 unchanged, 0 failed" in r.output
    assert (tmp_path / "out" / "2026-09-27" / "2026-09-27T040000Z-run-all.jsonl").is_file()


def test_cli_exits_1_when_a_log_fails(tmp_path, monkeypatch):
    LocalObjectStore(tmp_path / "stores" / "mr-canonical").put(KEY, b"bad", content_type="application/gzip")
    r = run_cli(tmp_path, monkeypatch)
    assert r.exit_code == 1 and f"failed {KEY}" in r.output


@pytest.mark.parametrize("option", ["--since", "--until"])
@pytest.mark.parametrize("value", ["2026-02-30", "yesterday", "", "2026-09-27\n"])
def test_cli_refuses_a_bad_day(tmp_path, monkeypatch, option, value):
    r = run_cli(tmp_path, monkeypatch, option, value)
    assert r.exit_code == 1 and f"{option} must be a date YYYY-MM-DD" in r.output


@pytest.mark.parametrize("value", ["0", "-1", "two"])
def test_cli_latest_must_be_a_positive_number(tmp_path, monkeypatch, value):
    assert run_cli(tmp_path, monkeypatch, "--latest", value).exit_code == 2  # Typer's usage error
