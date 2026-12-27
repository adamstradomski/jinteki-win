"""Clients and the ingest loop against the recorded fixtures."""

from __future__ import annotations

import json
from datetime import UTC, date, datetime

import httpx
import pytest

from helpers import make_env
from market_research.clock import FakeClock
from market_research.frontier import LIVE_INTERVAL, Frontier
from market_research.ingest import KNOWN_5XX_KEY, Ingestor, ReloadNotFound
from market_research.records import CobraTournament, dump
from market_research.sources import abr
from market_research.testing import normalize_url


def run(env, **kw):
    ing = Ingestor(
        env.settings, env.clock, env.http(**kw.pop("http_kw", {})), env.stores, parallel=False, **kw
    )
    stats = ing.run()
    return ing, stats


def urls(env):
    return [normalize_url(str(c.url)) for c in env.routes.calls]


BACKFILL_SINCE = date(2026, 6, 1)
# The items a backfill reads first to find events; the same set `runner.plan` reads.
LISTINGS = frozenset({"abr_list_full", "cobra_index", "cobra_catalog"})


def discover(env, since: date) -> set[str]:
    """Runs only a backfill's discovery listings. Returns the frontier keys of the events known after."""
    ing = Ingestor(
        env.settings,
        env.clock,
        env.http(unlimited_budget=True),
        env.stores,
        since=since,
        backfill=True,
        parallel=False,
    )
    ing.run(accept=lambda it: it.kind in LISTINGS)
    return {k for k, it in ing.frontier.items.items() if it.kind in ("abr_event", "cobra_tournament")}


def test_first_run_fetches_expected_items(tmp_path, clock):
    env = make_env(tmp_path, clock)
    ing, stats = run(env)
    f = ing.frontier.items
    # Non-Standard and private Cobra events are known but skipped; future ones are not recorded.
    assert f["cobra:tournament:5020"].last_status == "skipped_not_standard"
    assert f["cobra:tournament:5021"].last_status == "skipped_private"
    assert "cobra:tournament:5025" not in f
    # ABR guards: unapproved, conflict, non-Standard, too small events are never followed.
    for eid in (5302, 5303, 5304, 5306):
        assert f"abr:event:{eid}" not in f
    # No entries fetch for an event with no claims and no match data.
    assert "abr:event:5305" in f and "abr:entries:5305" not in f
    fetched = urls(env)
    assert not any("entries?id=5305" in u for u in fetched)
    # Open (participants-only) Cobra stage: no deck pages.
    assert not any("/tournaments/5012/players/" in u for u in fetched)
    # Every 4990 player's deck page was read once.
    assert sum("/tournaments/4990/players/" in u for u in fetched) == 16
    # The off-allowlist deck URL was never requested.
    assert not any("evil.example" in u for u in fetched)
    assert ing.quality.rejected_refs == 1
    assert stats.new_records > 100


def test_decklists_in_bulk_are_never_fetched_individually(tmp_path, clock):
    env = make_env(tmp_path, clock)
    ing, _ = run(env)
    single = [u for u in urls(env) if "/api/2.0/public/decklist/" in u]
    bulk_ids = set()
    for info in env.stores.source.list("nrdb/decklists/by_date/"):
        for d in env.stores.source.get_json(info.key)["decklists"]:
            bulk_ids |= {d["id"], d["uuid"]}
    assert single, "one claimed decklist is missing from by_date and needs a single fetch"
    for u in single:
        assert u.rsplit("/", 1)[1] not in bulk_ids
    in_bulk = [i for i in ing.frontier.items.values() if i.last_status == "in_bulk"]
    assert len(in_bulk) > 50


def test_second_run_is_conditional_and_writes_nothing(tmp_path, clock):
    env = make_env(tmp_path, clock)
    run(env)
    env.routes.calls.clear()
    before = len(env.stores.source.puts)  # type: ignore[attr-defined]
    clock.advance(24 * 3600)
    ing, stats = run(env)
    assert stats.new_records == 0
    assert len(env.stores.source.puts) == before  # type: ignore[attr-defined]
    validators = {}
    for r in env.routes.routes.values():
        h = r["headers"]
        if "ETag" in h or "Last-Modified" in h:
            validators[normalize_url(r["url"])] = h
    sent = [c for c in env.routes.calls if normalize_url(str(c.url)) in validators]
    assert sent
    for c in sent:
        assert "if-none-match" in c.headers or "if-modified-since" in c.headers, c.url
    assert ing.http.stats()["nrdb"].not_modified > 0


def test_304_yields_no_new_record(tmp_path, clock):
    env = make_env(tmp_path, clock)
    run(env)
    clock.advance(3600)
    item = Frontier.load(env.stores.canonical).items["nrdb:catalog:restrictions"]
    assert item.etag
    env.routes.calls.clear()
    before = list(env.stores.source.puts)  # type: ignore[attr-defined]
    run(env)
    req = [c for c in env.routes.calls if "/v3/public/restrictions" in str(c.url)][0]
    assert req.headers["if-none-match"] == item.etag
    assert env.stores.source.puts == before  # type: ignore[attr-defined]


def test_budget_exhaustion_defers_remaining_items(tmp_path, clock):
    env = make_env(tmp_path, clock, MR_BUDGET_COBRA="12")
    ing, _ = run(env)
    decks = [i for i in ing.frontier.items.values() if i.kind == "cobra_deck"]
    pending = [i for i in decks if not i.frozen]
    assert decks and pending, "remaining deck pages wait for the next run"
    assert all(i.next_due <= clock.now() for i in pending)
    assert ing.http.stats()["cobra"].requests == 12
    # The next run (fresh budget) continues where this one stopped.
    env2 = make_env(tmp_path, clock)
    env2.routes = env.routes
    env.routes.calls.clear()
    ing2, _ = run(env2)
    assert all(i.frozen for i in ing2.frontier.items.values() if i.kind == "cobra_deck")
    first_done = {i.key for i in decks if i.frozen}
    refetched = [u for u in urls(env) if "view_decks" in u and any(k.split(":")[3] in u for k in first_done)]
    assert refetched == []


def test_tripped_host_does_not_stop_others(tmp_path, clock):
    env = make_env(tmp_path, clock)
    for u in [r["url"] for r in env.routes.routes.values() if "alwaysberunning.net/api" in r["url"]]:
        env.routes.override(u, httpx.Response(500))
    ing, _ = run(env)
    assert ing.http.is_tripped("abr")
    assert any(i.kind == "cobra_deck" and i.frozen for i in ing.frontier.items.values())


def _logged(env, name):
    return [e for e in map(json.loads, env.log.getvalue().splitlines()) if e["event"] == name]


def test_failed_fetch_is_logged_with_the_item_key(tmp_path, clock):
    env = make_env(tmp_path, clock)
    env.routes.override("https://tournaments.nullsignal.games/tournaments/4990.json", httpx.Response(500))
    run(env)
    (e,) = _logged(env, "item_fetch_failed")
    assert e["key"] == "cobra:tournament:4990"
    assert (
        e["reason"]
        == "cobra: retries exhausted for https://tournaments.nullsignal.games/tournaments/4990.json"
    )


def test_tripped_host_is_logged_with_the_item_key(tmp_path, clock):
    env = make_env(tmp_path, clock)
    env.settings.max_failures = 1
    env.routes.override("https://tournaments.nullsignal.games/tournaments/4990.json", httpx.Response(500))
    run(env)
    (e,) = _logged(env, "host_stopped")
    assert (e["host_group"], e["key"]) == ("cobra", "cobra:tournament:4990")


def test_abr_claim_count_increase_enqueues_entries(tmp_path, clock):
    env = make_env(tmp_path, clock)
    ing, _ = run(env)
    it = ing.frontier.items["abr:entries:5284"]
    assert it.next_due > clock.now()
    recent = [
        r for r in env.routes.routes.values() if "start=2026.07.29." in r["url"] and "end" not in r["url"]
    ][0]
    events = json.loads((env.routes.root / recent["file"]).read_bytes())
    for e in events:
        if e["id"] == 5284:
            e["claim_count"] += 1
    env.routes.override(recent["url"], httpx.Response(200, json=events))
    clock.advance(3 * 3600)
    env.routes.calls.clear()
    ing2, _ = run(env)
    assert any("entries?id=5284" in u for u in urls(env))
    assert ing2.frontier.items["abr:entries:5284"].last_status == "ok"


def test_quarantine_on_unparsable_response(tmp_path, clock):
    env = make_env(tmp_path, clock)
    env.routes.override(
        "https://alwaysberunning.net/api/entries?id=5301", httpx.Response(200, content=b"<html>oops")
    )
    ing, _ = run(env)
    q = ing.quality.to_json()["quarantine"]
    assert [e["key"] for e in q] == ["abr:entries:5301"]
    assert set(q[0]) == {"key", "error", "payload_sha256"}
    stored = env.stores.canonical.get_json("state/ingest_quality.json")
    assert stored["quarantine"][0]["key"] == "abr:entries:5301"


def test_abr_results_page_left_short_by_a_bad_event_is_not_the_last(tmp_path, clock):
    env = make_env(tmp_path, clock)
    env.settings.abr_page_size = 2
    ev = {"id": 1, "date": "2026.09.05.", "format": "Standard", "approved": 1, "concluded": True}
    bad = dict(ev, id=2, date="2026.02.30.")
    env.routes.override(abr.results_url(0, 2), httpx.Response(200, json=[ev, bad]))
    env.routes.override(abr.results_url(2, 2), httpx.Response(200, json=[dict(ev, id=3)]))
    ing = Ingestor(env.settings, env.clock, env.http(), env.stores, parallel=False)
    assert sorted(ing.reload_abr_events([1, 3])) == [1, 3]
    assert [e["key"] for e in ing.quality.quarantine] == ["abr:event:2"]


def test_oversized_response_is_quarantined(tmp_path, clock):
    env = make_env(tmp_path, clock)
    env.routes.override(
        "https://alwaysberunning.net/api/entries?id=5301",
        httpx.Response(200, content=b"[" + b" " * 6_000_000 + b"]"),
    )
    ing, _ = run(env)
    assert any(e["key"] == "abr:entries:5301" for e in ing.quality.to_json()["quarantine"])


def test_retry_after_on_429(tmp_path, clock):
    env = make_env(tmp_path, clock)
    u = "https://alwaysberunning.net/api/entries?id=5240"
    env.routes.override(u, httpx.Response(429, headers={"Retry-After": "42"}), httpx.Response(200, json=[]))
    run(env)
    assert 42 in clock.sleeps


def test_live_tournament_rechecked_and_decks_wait(tmp_path, clock):
    env = make_env(tmp_path, clock)
    clock.advance(-6 * 86400)  # 2026-09-21: Worlds ended two days ago
    ing, _ = run(env)
    t = ing.frontier.items["cobra:tournament:4990"]
    assert t.interval_s == 6 * 3600
    assert not any(
        i.kind == "cobra_deck" for i in ing.frontier.items.values() if i.entity_id.startswith("4990:")
    )
    clock.advance(4 * 86400)
    ing2, _ = run(env)
    assert any(
        i.kind == "cobra_deck" for i in ing2.frontier.items.values() if i.entity_id.startswith("4990:")
    )


COBRA_INDEX = (
    "https://tournaments.nullsignal.games/api/v1/public/tournaments?page[number]=1&page[size]=250&sort=-id"
)
COBRA_ONLY = {"cobra_catalog", "cobra_index", "cobra_tournament"}


def _index_without_format(env, tid):
    doc = json.loads(env.routes.body(COBRA_INDEX))
    for item in doc["data"]:
        if item["id"] == str(tid):
            item["attributes"]["format_id"] = None
    env.routes.override(COBRA_INDEX, httpx.Response(200, json=doc))


def test_cobra_event_without_format_is_fetched(tmp_path, clock):
    # Seen live: Cobra events created before early 2025 have no format; normalization decides.
    env = make_env(tmp_path, clock)
    _index_without_format(env, 5015)
    ing = Ingestor(env.settings, env.clock, env.http(), env.stores, parallel=False)
    ing.run(accept=lambda it: it.kind in COBRA_ONLY)
    assert ing.frontier.items["cobra:tournament:5015"].last_status == "ok"
    assert env.stores.source.get_json("cobra/tournament/5015.json")["results_fetched"]


def test_backfill_rechecks_event_skipped_for_missing_format(tmp_path, clock):
    env = make_env(tmp_path, clock)
    _index_without_format(env, 5015)
    f = Frontier()
    f.mark_known(
        "cobra:tournament:5015",
        source="cobra",
        kind="cobra_tournament",
        entity_id="5015",
        now=clock.now(),
        status="skipped_not_standard",
    )
    f.save(env.stores.canonical)
    daily = Ingestor(env.settings, env.clock, env.http(), env.stores, parallel=False)
    daily.run(accept=lambda it: it.kind in COBRA_ONLY)
    assert daily.frontier.items["cobra:tournament:5015"].last_status == "skipped_not_standard"
    ing = Ingestor(
        env.settings, env.clock, env.http(), env.stores, since=date(2026, 6, 1), backfill=True, parallel=False
    )
    ing.run(accept=lambda it: it.kind in COBRA_ONLY)
    it = ing.frontier.items["cobra:tournament:5015"]
    assert it.last_status == "ok" and it.priority > 0
    assert env.stores.source.get_json("cobra/tournament/5015.json")["results_fetched"]
    # An event whose format is set to another one stays skipped.
    assert ing.frontier.items["cobra:tournament:5020"].last_status == "skipped_not_standard"


def _serve_cobra_show(env, tid):
    doc = json.loads(env.routes.body(COBRA_INDEX))
    item = next(i for i in doc["data"] if i["id"] == str(tid))
    env.routes.override(
        f"https://tournaments.nullsignal.games/api/v1/public/tournaments/{tid}",
        httpx.Response(200, json={"data": item}),
    )


def _reloader(env):
    return Ingestor(env.settings, env.clock, env.http(), env.stores, parallel=False)


def test_reload_cobra_fetches_the_tournament_and_its_decks_again(tmp_path, clock):
    env = make_env(tmp_path, clock)
    run(env)
    _serve_cobra_show(env, 4990)
    env.routes.calls.clear()
    ing = _reloader(env)
    ing.reload(cobra_ids=[4990])
    fetched = urls(env)
    assert sum(u.endswith("/tournaments/4990.json") for u in fetched) == 1  # results, unconditionally
    assert sum("/tournaments/4990/players/" in u for u in fetched) == 16  # every deck page again
    assert all("4990" in u or "robots.txt" in u for u in fetched), fetched  # nothing else
    assert all(
        i.frozen for k, i in ing.frontier.items.items() if k.startswith("cobra:deck:4990:")
    )  # settled again afterwards


def test_reload_cobra_fetches_decks_of_a_live_tournament(tmp_path):
    # 4990 is dated 2026-09-19: a day later it is still live, so a scheduled run leaves its decks.
    env = make_env(tmp_path, FakeClock(datetime(2026, 9, 20, 12, tzinfo=UTC)))
    run(env)
    assert not any("/tournaments/4990/players/" in u for u in urls(env))
    _serve_cobra_show(env, 4990)
    env.routes.calls.clear()
    ing = _reloader(env)
    ing.reload(cobra_ids=[4990])
    assert sum("/tournaments/4990/players/" in u for u in urls(env)) == 16
    # Its results are still rechecked as live afterwards.
    assert ing.frontier.items["cobra:tournament:4990"].interval_s == LIVE_INTERVAL


def test_reload_abr_fetches_entries_even_outside_discovery_rules(tmp_path, clock):
    env = make_env(tmp_path, clock)
    run(env)
    env.routes.calls.clear()
    ing = _reloader(env)
    # 5305 has no claims and no match data: discovery never reads its entries.
    ing.reload(abr_ids=[5305, 5250])
    fetched = urls(env)
    assert any("/api/tournaments/results" in u for u in fetched)
    assert any("entries?id=5305" in u for u in fetched)
    assert ing.frontier.items["abr:entries:5305"].last_status is not None
    # Unchanged entries still have their claimed decklists looked up again, in the daily lists.
    assert any("entries?id=5250" in u for u in fetched)
    assert any("/decklists/by_date/2026-06-" in u for u in fetched)


def test_reload_keeps_stored_results_when_refetch_fails(tmp_path, clock):
    env = make_env(tmp_path, clock)
    run(env)
    _serve_cobra_show(env, 4990)
    env.routes.override("https://tournaments.nullsignal.games/tournaments/4990.json", httpx.Response(500))
    _reloader(env).reload(cobra_ids=[4990])
    stored = env.stores.source.get_json("cobra/tournament/4990.json")
    assert stored["results_fetched"] and stored["pairings"]


def test_reload_of_unknown_tournament_writes_nothing(tmp_path, clock):
    env = make_env(tmp_path, clock)
    run(env)
    _serve_cobra_show(env, 4990)
    before = len(env.stores.source.puts)  # type: ignore[attr-defined]
    with pytest.raises(ReloadNotFound) as e:
        _reloader(env).reload(cobra_ids=[4990, 999999], abr_ids=[5305, 1])
    assert e.value.missing == ["cobra:999999", "abr:1"]
    assert len(env.stores.source.puts) == before  # type: ignore[attr-defined]


def test_longer_backfill_discovers_events_a_shorter_one_did_not_reach(tmp_path, clock):
    # Seen live: a 30-day backfill followed by a two-year one found no older events, because the
    # listings were already done and Cobra's index stopped at the first known event.
    env = make_env(tmp_path / "rerun", clock)
    short = discover(env, date(2026, 9, 1))
    longer = discover(env, BACKFILL_SINCE)
    fresh = discover(make_env(tmp_path / "fresh", clock), BACKFILL_SINCE)
    assert fresh > short
    assert longer == fresh


def test_backfill_index_read_fills_in_a_missing_cobra_name(tmp_path, clock):
    # Tournaments stored before names were kept get theirs on the next backfill's index read.
    env = make_env(tmp_path, clock)
    discover(env, BACKFILL_SINCE)
    key = "cobra/tournament/4990.json"
    stored = CobraTournament.model_validate(env.stores.source.get_json(key))
    assert stored.name
    # As collected before names were kept: no name, and a hash computed without one.
    env.stores.source.put_json(key, dump(stored.model_copy(update={"name": None}).hashed()))
    discover(env, BACKFILL_SINCE)
    assert env.stores.source.get_json(key)["name"] == stored.name


def backfill_ingest(env, since: date = BACKFILL_SINCE):
    ing = Ingestor(
        env.settings,
        env.clock,
        env.http(unlimited_budget=True),
        env.stores,
        since=since,
        backfill=True,
        parallel=False,
    )
    return ing.run()


def test_backfill_reads_each_day_once_and_keeps_the_skip_rules(tmp_path, clock):
    env = make_env(tmp_path, clock)
    backfill_ingest(env)
    fetched = urls(env)
    assert not any("entries?id=5305" in u for u in fetched)  # no claims, no match data
    assert not any("/tournaments/5012/players/" in u for u in fetched)  # open stage: no deck pages
    bulk = set()
    for info in env.stores.source.list("nrdb/decklists/by_date/"):
        for d in env.stores.source.get_json(info.key)["decklists"]:
            bulk |= {d["id"], d["uuid"]}
    singles = [u.rsplit("/", 1)[1] for u in fetched if "/public/decklist/" in u]
    assert singles and not set(singles) & bulk
    days = [u for u in fetched if "/decklists/by_date/" in u]
    assert len(days) == len(set(days)) == (date(2026, 9, 27) - BACKFILL_SINCE).days + 1


def test_interrupted_backfill_resumes_without_refetching(tmp_path, clock, monkeypatch):
    env = make_env(tmp_path, clock)
    boom = normalize_url("https://tournaments.nullsignal.games/tournaments/4990/players/59700/view_decks")
    respond = env.routes.respond

    def explode(request):
        if normalize_url(str(request.url)) == boom:
            raise RuntimeError("network gone")
        return respond(request)

    monkeypatch.setattr(env.routes, "respond", explode)
    with pytest.raises(RuntimeError):
        backfill_ingest(env)
    done_first = urls(env)
    assert done_first
    monkeypatch.setattr(env.routes, "respond", respond)
    env.routes.calls.clear()
    backfill_ingest(env)
    again = urls(env)
    # A backfill always re-reads the discovery listings; nothing else is fetched twice.
    listing = ("robots.txt", "/api/tournaments/results", "/public/tournaments?")
    refetched = [u for u in again if u in done_first and not any(x in u for x in listing)]
    assert boom in again
    assert refetched == []


# ----- known 5xx: items that kept failing are tried once per run -----

NRTM_4990 = "https://tournaments.nullsignal.games/tournaments/4990.json"
KEY_4990 = "cobra:tournament:4990"


def _calls_to(env, url):
    return sum(u == url for u in urls(env))


def _stored_known(env):
    return env.stores.canonical.get_json(KNOWN_5XX_KEY)


def _next_run(env, clock):
    """Runs again once the failed item is due (failures retry after 6 hours)."""
    clock.advance(7 * 3600)
    env.routes.calls.clear()
    return run(env)


def test_new_5xx_is_retried_with_backoff_then_listed(tmp_path, clock):
    env = make_env(tmp_path, clock)
    env.routes.override(NRTM_4990, httpx.Response(500))
    ing, _ = run(env)
    assert _calls_to(env, NRTM_4990) == 4
    assert ing.known_5xx[KEY_4990]["status"] == 500
    assert _stored_known(env)[KEY_4990]["failures"] == 1
    (e,) = _logged(env, "known_5xx_added")
    assert e["key"] == KEY_4990


def test_listed_item_is_tried_once_and_stays_listed(tmp_path, clock):
    env = make_env(tmp_path, clock)
    env.routes.override(NRTM_4990, httpx.Response(500))
    run(env)
    _next_run(env, clock)
    assert _calls_to(env, NRTM_4990) == 1
    stored = _stored_known(env)[KEY_4990]
    assert stored["failures"] == 2 and stored["first_failed"] < stored["last_failed"]


def test_listed_item_that_answers_leaves_the_list(tmp_path, clock):
    env = make_env(tmp_path, clock)
    env.routes.override(NRTM_4990, httpx.Response(500))
    run(env)
    env.routes.overrides.clear()
    ing, _ = _next_run(env, clock)
    assert _calls_to(env, NRTM_4990) == 1
    assert KEY_4990 not in ing.known_5xx and KEY_4990 not in _stored_known(env)
    assert [e["key"] for e in _logged(env, "known_5xx_removed")] == [KEY_4990]


def test_listed_item_answering_404_leaves_the_list(tmp_path, clock):
    env = make_env(tmp_path, clock)
    env.routes.override(NRTM_4990, httpx.Response(500))
    run(env)
    env.routes.override(NRTM_4990, httpx.Response(404))
    _next_run(env, clock)
    assert KEY_4990 not in _stored_known(env)


def test_listed_item_with_a_transport_error_stays_listed(tmp_path, clock):
    env = make_env(tmp_path, clock)
    env.routes.override(NRTM_4990, httpx.Response(500))
    run(env)
    real = env.routes.respond

    def flaky(request):
        if str(request.url) == NRTM_4990:
            env.routes.calls.append(request)
            raise httpx.ConnectError("boom")
        return real(request)

    env.routes.respond = flaky  # type: ignore[method-assign]
    _next_run(env, clock)
    assert _stored_known(env)[KEY_4990]["failures"] == 1  # no answer: neither removed nor counted


def test_429_after_retries_is_not_listed(tmp_path, clock):
    env = make_env(tmp_path, clock)
    env.routes.override(NRTM_4990, httpx.Response(429, headers={"Retry-After": "1"}))
    ing, _ = run(env)
    assert KEY_4990 not in ing.known_5xx


def test_reload_retries_a_listed_tournament_in_full(tmp_path, clock):
    env = make_env(tmp_path, clock)
    run(env)
    env.stores.canonical.put_json(KNOWN_5XX_KEY, {KEY_4990: {"status": 500, "failures": 3}})
    env.routes.override(NRTM_4990, httpx.Response(500))
    env.routes.calls.clear()
    _serve_cobra_show(env, 4990)
    _reloader(env).reload(cobra_ids=[4990])
    assert _calls_to(env, NRTM_4990) == 4


def test_failing_robots_txt_lists_no_item(tmp_path, clock):
    env = make_env(tmp_path, clock)
    env.routes.override("https://tournaments.nullsignal.games/robots.txt", httpx.Response(503))
    ing, _ = run(env)
    assert ing.known_5xx == {}  # no item's own URL was ever requested
