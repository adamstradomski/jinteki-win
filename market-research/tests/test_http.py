from __future__ import annotations

import io
import json
import random
import threading

import httpx
import pytest
import respx

from market_research import logs
from market_research.clock import FakeClock
from market_research.config import Settings
from market_research.http import (
    BudgetExhausted,
    EndpointStats,
    FetchFailed,
    HostTripped,
    PoliteHttp,
    RequestRefused,
    ResponseTooLarge,
    endpoint_of,
)
from market_research.storage import LocalObjectStore

ABR = "https://alwaysberunning.net"
NRDB = "https://netrunnerdb.com"
COBRA = "https://tournaments.nullsignal.games"


def make(settings: Settings, clock: FakeClock, rng: random.Random, **kw: object) -> PoliteHttp:
    return PoliteHttp(settings, clock, rng=rng, **kw)  # type: ignore[arg-type]


@pytest.fixture
def mock():
    with respx.mock(assert_all_called=False) as m:
        for host in (
            "alwaysberunning.net",
            "netrunnerdb.com",
            "tournaments.nullsignal.games",
            "api.netrunnerdb.com",
        ):
            m.get(f"https://{host}/robots.txt").respond(200, text="User-agent: *\nDisallow: /private/\n")
        yield m


def test_rate_limit_and_jitter_bounds(settings, clock, rng, mock):
    mock.get(f"{ABR}/api/x").respond(200, json={})
    h = make(settings, clock, rng)
    for _ in range(20):
        h.get(f"{ABR}/api/x")
    waits = [s for s in clock.sleeps if s > 0]
    # robots + 20 requests = 21 requests; every one after the first waits 2s ±20%.
    assert len(waits) == 20
    assert all(1.6 - 1e-9 <= w <= 2.4 + 1e-9 for w in waits)
    assert len({round(w, 6) for w in waits}) > 1  # jittered
    assert h.stats()["abr"].requests == 21


def test_user_agent_and_gzip(settings, clock, rng, mock):
    route = mock.get(f"{ABR}/api/x").respond(200, json={})
    make(settings, clock, rng).get(f"{ABR}/api/x")
    req = route.calls.last.request
    assert req.headers["user-agent"].startswith(
        "MarketResearch/0.1.0 (+https://jinteki.win/market-research; "
    )
    assert "ops@example.invalid" in req.headers["user-agent"]
    assert "gzip" in req.headers["accept-encoding"]


def test_retry_after_is_honoured(settings, clock, rng, mock):
    mock.get(f"{ABR}/api/x").mock(
        side_effect=[httpx.Response(429, headers={"Retry-After": "17"}), httpx.Response(200, json={})]
    )
    r = make(settings, clock, rng).get(f"{ABR}/api/x")
    assert r.status == 200
    assert 17 in clock.sleeps


def test_retry_after_http_date(settings, clock, rng, mock):
    mock.get(f"{ABR}/api/x").mock(
        side_effect=[
            httpx.Response(503, headers={"Retry-After": "Sun, 27 Sep 2026 04:00:30 GMT"}),
            httpx.Response(200, json={}),
        ]
    )
    make(settings, clock, rng).get(f"{ABR}/api/x")
    assert any(25 <= s <= 30 for s in clock.sleeps)


def test_exponential_backoff_then_fail(settings, clock, rng, mock):
    settings.max_failures = 99
    mock.get(f"{ABR}/api/x").respond(500)
    h = make(settings, clock, rng)
    with pytest.raises(FetchFailed):
        h.get(f"{ABR}/api/x")
    backoffs = [s for s in clock.sleeps if s in (2.0, 4.0, 8.0)]
    assert backoffs == [2.0, 4.0, 8.0]


def test_backoff_cap(settings, clock, rng, mock):
    settings.backoff_base_s = 200
    settings.max_failures = 99
    mock.get(f"{ABR}/api/x").respond(502)
    with pytest.raises(FetchFailed):
        make(settings, clock, rng).get(f"{ABR}/api/x")
    assert max(clock.sleeps) == 300


def test_circuit_breaker_trips_after_five_failures(settings, clock, rng, mock):
    mock.get(f"{ABR}/api/x").respond(500)
    ok = mock.get(f"{NRDB}/api/ok").respond(200, json={})
    h = make(settings, clock, rng)
    with pytest.raises(FetchFailed):
        h.get(f"{ABR}/api/x")  # 4 failures
    with pytest.raises(HostTripped):
        h.get(f"{ABR}/api/x")  # 5th trips
    assert h.is_tripped("abr")
    before = h.stats()["abr"].requests
    with pytest.raises(HostTripped):
        h.get(f"{ABR}/api/x")
    assert h.stats()["abr"].requests == before  # no further requests to a tripped host
    h.get(f"{NRDB}/api/ok")  # other hosts unaffected
    assert ok.called


def test_budget_exhaustion(settings, clock, rng, mock):
    settings.hosts["abr"].budget = 3
    mock.get(f"{ABR}/api/x").respond(200, json={})
    h = make(settings, clock, rng)
    h.get(f"{ABR}/api/x")
    h.get(f"{ABR}/api/x")  # robots + 2 = 3
    with pytest.raises(BudgetExhausted):
        h.get(f"{ABR}/api/x")
    assert h.remaining("abr") == 0


def test_unlimited_budget(settings, clock, rng, mock):
    settings.hosts["abr"].budget = 1
    mock.get(f"{ABR}/api/x").respond(200, json={})
    h = make(settings, clock, rng, unlimited_budget=True)
    for _ in range(3):
        h.get(f"{ABR}/api/x")
    assert h.remaining("abr") == float("inf")


def test_conditional_headers_and_304(settings, clock, rng, mock):
    route = mock.get(f"{NRDB}/api/c").respond(304)
    h = make(settings, clock, rng)
    r = h.get(f"{NRDB}/api/c", etag='"abc"', last_modified="Sat, 26 Sep 2026 10:00:00 GMT")
    assert r.not_modified
    req = route.calls.last.request
    assert req.headers["if-none-match"] == '"abc"'
    assert req.headers["if-modified-since"] == "Sat, 26 Sep 2026 10:00:00 GMT"
    assert h.stats()["nrdb"].not_modified == 1


@pytest.mark.parametrize(
    "url",
    [
        "https://evil.example/x",
        "http://alwaysberunning.net/api",
        "https://alwaysberunning.net:8443/api",
        "https://user:pw@alwaysberunning.net/api",
        "https://makers-eye.com/",
        "file:///etc/passwd",
    ],
)
def test_off_allowlist_refused(settings, clock, rng, mock, url):
    with pytest.raises(RequestRefused):
        make(settings, clock, rng).get(url)


def test_cross_host_redirect_refused(settings, clock, rng, mock):
    mock.get(f"{ABR}/r1").respond(302, headers={"Location": "https://netrunnerdb.com/x"})
    mock.get(f"{ABR}/r2").respond(302, headers={"Location": "https://evil.example/x"})
    h = make(settings, clock, rng)
    with pytest.raises(RequestRefused):
        h.get(f"{ABR}/r1")
    with pytest.raises(RequestRefused):
        h.get(f"{ABR}/r2")


def test_same_host_redirect_followed(settings, clock, rng, mock):
    mock.get(f"{ABR}/r").respond(301, headers={"Location": "/api/final"})
    mock.get(f"{ABR}/api/final").respond(200, json={"ok": 1})
    assert make(settings, clock, rng).get(f"{ABR}/r").json() == {"ok": 1}


def test_size_cap_aborts(settings, clock, rng, mock):
    settings.max_response_bytes = 1000
    mock.get(f"{ABR}/big").respond(200, content=b"x" * 5000)
    mock.get(f"{ABR}/declared").respond(200, headers={"Content-Length": "999999"}, content=b"x")
    h = make(settings, clock, rng)
    with pytest.raises(ResponseTooLarge):
        h.get(f"{ABR}/big")
    with pytest.raises(ResponseTooLarge):
        h.get(f"{ABR}/declared")


def test_robots_disallow_obeyed(settings, clock, rng, mock):
    route = mock.get(f"{ABR}/private/thing").respond(200)
    with pytest.raises(RequestRefused):
        make(settings, clock, rng).get(f"{ABR}/private/thing")
    assert not route.called


def test_robots_cached_in_store_for_24h(settings, clock, rng, mock, tmp_path):
    store = LocalObjectStore(tmp_path)
    mock.get(f"{ABR}/api/x").respond(200, json={})
    make(settings, clock, rng, robots_store=store).get(f"{ABR}/api/x")
    robots = mock.routes[0]
    assert robots.call_count == 1
    make(settings, clock, rng, robots_store=store).get(f"{ABR}/api/x")
    assert robots.call_count == 1  # served from the store
    clock.advance(25 * 3600)
    make(settings, clock, rng, robots_store=store).get(f"{ABR}/api/x")
    assert robots.call_count == 2


def test_robots_is_per_host_within_a_shared_group(settings, clock, rng):
    # netrunnerdb.com and api.netrunnerdb.com share the "nrdb" group but not their robots.txt.
    api = "https://api.netrunnerdb.com"
    with respx.mock(assert_all_called=False) as m:
        m.get(f"{NRDB}/robots.txt").respond(200, text="User-agent: *\nDisallow: /\n")
        api_robots = m.get(f"{api}/robots.txt").respond(200, text="")
        m.get(f"{api}/api/v3/public/cards").respond(200, json={})
        page = m.get(f"{NRDB}/api/2.0/public/decklists").respond(200, json={})
        h = make(settings, clock, rng)
        assert h.get(f"{api}/api/v3/public/cards").status == 200
        with pytest.raises(RequestRefused):
            h.get(f"{NRDB}/api/2.0/public/decklists")
        assert not page.called
        assert h.get(f"{api}/api/v3/public/cards").status == 200
        assert api_robots.call_count == 1


def test_missing_robots_allows_and_5xx_robots_disallows(settings, clock, rng):
    with respx.mock() as m:
        m.get(f"{ABR}/robots.txt").respond(404)
        m.get(f"{ABR}/a").respond(200)
        m.get(f"{NRDB}/robots.txt").respond(503)
        make(settings, clock, rng).get(f"{ABR}/a")
        settings.max_failures = 99
        with pytest.raises(FetchFailed):
            make(settings, clock, rng).get(f"{NRDB}/a")


def test_transport_error_retried(settings, clock, rng, mock):
    mock.get(f"{ABR}/t").mock(side_effect=[httpx.ConnectError("boom"), httpx.Response(200, json={})])
    assert make(settings, clock, rng).get(f"{ABR}/t").status == 200


def test_404_is_not_a_failure(settings, clock, rng, mock):
    mock.get(f"{ABR}/nf").respond(404)
    h = make(settings, clock, rng)
    assert h.get(f"{ABR}/nf").status == 404
    assert h.stats()["abr"].consecutive_failures == 0


def test_unreadable_retry_after_falls_back_to_backoff(settings, clock, rng, mock):
    mock.get(f"{ABR}/api/x").mock(
        side_effect=[httpx.Response(503, headers={"Retry-After": "soon"}), httpx.Response(200, json={})]
    )
    assert make(settings, clock, rng).get(f"{ABR}/api/x").status == 200
    assert 2.0 in clock.sleeps  # the first backoff step


def test_redirect_without_location_is_returned_as_is(settings, clock, rng, mock):
    mock.get(f"{ABR}/r").respond(302)
    assert make(settings, clock, rng).get(f"{ABR}/r").status == 302


def test_redirect_loop_is_refused(settings, clock, rng, mock):
    loop = mock.get(f"{ABR}/loop").respond(302, headers={"Location": "/loop"})
    with pytest.raises(RequestRefused, match="too many redirects"):
        make(settings, clock, rng).get(f"{ABR}/loop")
    assert loop.call_count == 4  # the request and three redirects


def test_size_cap_applies_to_a_body_without_content_length(settings, clock, rng, mock):
    settings.max_response_bytes = 1000
    chunked = mock.get(f"{ABR}/chunked").mock(
        return_value=httpx.Response(200, content=iter([b"x" * 600, b"x" * 600]))
    )
    with pytest.raises(ResponseTooLarge, match="over 1000 bytes"):
        make(settings, clock, rng).get(f"{ABR}/chunked")
    assert "content-length" not in chunked.calls.last.response.headers


@pytest.fixture
def events():
    """The JSON log lines written during the test, parsed."""
    buf = io.StringIO()
    logs.configure(buf)
    return lambda name: [e for e in map(json.loads, buf.getvalue().splitlines()) if e["event"] == name]


def test_retryable_status_log_names_the_url_and_attempt(settings, clock, rng, mock, events):
    settings.max_failures = 99
    mock.get(f"{ABR}/api/x").respond(500)
    with pytest.raises(FetchFailed):
        make(settings, clock, rng).get(f"{ABR}/api/x?id=7")
    logged = events("http_retryable_status")
    assert [(e["url"], e["attempt"], e["status"]) for e in logged] == [
        (f"{ABR}/api/x?id=7", n, 500) for n in (1, 2, 3, 4)
    ]


def test_transport_error_log_names_the_url(settings, clock, rng, mock, events):
    mock.get(f"{ABR}/t").mock(side_effect=[httpx.ConnectError("boom"), httpx.Response(200, json={})])
    make(settings, clock, rng).get(f"{ABR}/t")
    (e,) = events("http_transport_error")
    assert (e["url"], e["attempt"], e["error"]) == (f"{ABR}/t", 1, "ConnectError")


def test_circuit_breaker_log_names_the_url_that_tripped_it(settings, clock, rng, mock, events):
    settings.max_failures = 2
    mock.get(f"{ABR}/api/x").respond(500)
    with pytest.raises(HostTripped):
        make(settings, clock, rng).get(f"{ABR}/api/x")
    (e,) = events("circuit_breaker_tripped")
    assert e["url"] == f"{ABR}/api/x"


def test_fetch_failed_message_names_the_url(settings, clock, rng, mock):
    settings.max_failures = 99
    mock.get(f"{ABR}/api/x").respond(503)
    with pytest.raises(FetchFailed, match=r"^abr: retries exhausted for https://alwaysberunning\.net/api/x$"):
        make(settings, clock, rng).get(f"{ABR}/api/x")


# ----- request log and endpoint timing -----


def test_every_attempt_is_logged_with_path_status_and_attempt(settings, clock, rng, mock, events):
    settings.max_failures = 99
    mock.get(f"{ABR}/api/entries").mock(side_effect=[httpx.Response(500), httpx.Response(200, json={})])
    make(settings, clock, rng).get(f"{ABR}/api/entries?id=5379")
    logged = [e for e in events("http_request") if e["path"] != "/robots.txt"]
    assert [(e["path"], e["status"], e["attempt"], e["level"]) for e in logged] == [
        ("/api/entries?id=5379", 500, 1, "debug"),
        ("/api/entries?id=5379", 200, 2, "debug"),
    ]
    assert {(e["host"], e["host_group"], e["method"]) for e in logged} == {
        ("alwaysberunning.net", "abr", "GET")
    }


def test_request_time_excludes_the_politeness_wait(settings, clock, rng, mock, events):
    def slow(request):
        clock.advance(0.25)  # the server takes 250 ms to answer
        return httpx.Response(200, json={})

    mock.get(f"{ABR}/api/x").mock(side_effect=slow)
    h = make(settings, clock, rng)
    h.get(f"{ABR}/api/x")
    h.get(f"{ABR}/api/x")  # waits about 2 s for its turn first
    assert any(s > 1 for s in clock.sleeps)
    timed = [e["duration_ms"] for e in events("http_request") if e["path"] == "/api/x"]
    assert timed == [250.0, 250.0]


def test_transport_error_is_logged_without_a_status(settings, clock, rng, mock, events):
    mock.get(f"{ABR}/t").mock(side_effect=[httpx.ConnectError("boom"), httpx.Response(200, json={})])
    make(settings, clock, rng).get(f"{ABR}/t")
    first = next(e for e in events("http_request") if e["path"] == "/t")
    assert (first["status"], first["error"], first["bytes"]) == (None, "ConnectError", 0)


def test_response_size_is_logged(settings, clock, rng, mock, events):
    mock.get(f"{ABR}/api/x").respond(200, content=b"x" * 123)
    make(settings, clock, rng).get(f"{ABR}/api/x")
    (e,) = [e for e in events("http_request") if e["path"] == "/api/x"]
    assert e["bytes"] == 123


def test_a_failing_request_log_never_fails_the_request(settings, clock, rng, mock, events, monkeypatch):
    import market_research.http as http_mod

    def broken(url):
        raise RuntimeError("boom")

    monkeypatch.setattr(http_mod, "endpoint_of", broken)
    mock.get(f"{ABR}/api/x").respond(200, json={"ok": 1})
    assert make(settings, clock, rng).get(f"{ABR}/api/x").json() == {"ok": 1}
    assert events("http_request_log_failed")[0]["error"] == "RuntimeError"


@pytest.mark.parametrize(
    ("url", "endpoint"),
    [
        # a numeric segment, with or without a file extension
        (
            f"{COBRA}/api/v1/public/tournaments/3879",
            "tournaments.nullsignal.games/api/v1/public/tournaments/{id}",
        ),
        (f"{COBRA}/tournaments/3879.json", "tournaments.nullsignal.games/tournaments/{id}.json"),
        (
            f"{COBRA}/tournaments/12/players/34/view_decks",
            "tournaments.nullsignal.games/tournaments/{id}/players/{id}/view_decks",
        ),
        # a date
        (
            f"{NRDB}/api/2.0/public/decklists/by_date/2026-10-30",
            "netrunnerdb.com/api/2.0/public/decklists/by_date/{date}",
        ),
        # a UUID, in either case
        (
            f"{NRDB}/api/2.0/public/deck/0a1B2c3D-0a1b-2c3d-4e5f-0a1b2c3d4e5f",
            "netrunnerdb.com/api/2.0/public/deck/{uuid}",
        ),
        # the query is left out
        (f"{ABR}/api/entries?id=5379", "alwaysberunning.net/api/entries"),
        (
            f"{ABR}/api/tournaments/results?limit=200&offset=400",
            "alwaysberunning.net/api/tournaments/results",
        ),
        # a version number is not an ID
        (f"{NRDB}/api/2.0/public/decklist/xyz", "netrunnerdb.com/api/2.0/public/decklist/xyz"),
        # non-ASCII digits are not an ID or a date
        (f"{ABR}/api/٣٤", "alwaysberunning.net/api/٣٤"),
        (f"{NRDB}/by_date/٢٠٢٦-١٠-٣٠", "netrunnerdb.com/by_date/٢٠٢٦-١٠-٣٠"),
        # the host is lower-cased
        ("https://AlwaysBeRunning.net/api/x", "alwaysberunning.net/api/x"),
    ],
)
def test_endpoint_of(url, endpoint):
    assert endpoint_of(url) == endpoint


def test_endpoint_stats_min_avg_max(settings, clock, rng, mock):
    times = iter([0.1, 0.3, 0.2])

    def timed(request):
        clock.advance(next(times))
        return httpx.Response(200, json={})

    mock.get(f"{ABR}/api/entries").mock(side_effect=timed)
    h = make(settings, clock, rng)
    for tid in (1, 2, 3):
        h.get(f"{ABR}/api/entries?id={tid}")
    st = h.endpoint_stats()["alwaysberunning.net/api/entries"]
    assert st.report("e") == {
        "endpoint": "e",
        "calls": 3,
        "errors": 0,
        "min_ms": 100,
        "avg_ms": 200,
        "max_ms": 300,
        "total_s": 0.6,
    }


def test_endpoint_stats_count_5xx_and_transport_errors(settings, clock, rng, mock):
    settings.max_failures = 99
    mock.get(f"{ABR}/api/x").mock(
        side_effect=[httpx.Response(503), httpx.ConnectError("boom"), httpx.Response(404)]
    )
    h = make(settings, clock, rng)
    h.get(f"{ABR}/api/x")
    st = h.endpoint_stats()["alwaysberunning.net/api/x"]
    assert (st.calls, st.errors) == (3, 2)  # a 404 is an answer, not an error


def test_endpoint_stats_merge():
    a, b = EndpointStats(), EndpointStats()
    a.add(0.2, error=False)
    b.add(0.1, error=True)
    b.add(0.5, error=False)
    a.merge(b)
    a.merge(EndpointStats())  # an empty one changes nothing
    assert (a.calls, a.errors, a.min_s, a.max_s, round(a.total_s, 6)) == (3, 1, 0.1, 0.5, 0.8)


# ----- single attempt (known 5xx) -----


def test_single_attempt_makes_one_request_without_backoff(settings, clock, rng, mock):
    route = mock.get(f"{ABR}/api/x").respond(500)
    h = make(settings, clock, rng)
    with h.single_attempt(), pytest.raises(FetchFailed, match="single attempt failed") as e:
        h.get(f"{ABR}/api/x")
    assert route.call_count == 1
    assert e.value.status == 500


def test_single_attempt_failure_does_not_move_the_breaker(settings, clock, rng, mock):
    mock.get(f"{ABR}/api/x").respond(500)
    h = make(settings, clock, rng)
    with h.single_attempt(), pytest.raises(FetchFailed):
        h.get(f"{ABR}/api/x")
    assert h.stats()["abr"].consecutive_failures == 0


def test_single_attempt_ends_with_its_block(settings, clock, rng, mock):
    settings.max_failures = 99
    route = mock.get(f"{ABR}/api/x").respond(500)
    h = make(settings, clock, rng)
    with h.single_attempt(), pytest.raises(FetchFailed):
        h.get(f"{ABR}/api/x")
    with pytest.raises(FetchFailed):
        h.get(f"{ABR}/api/x")
    assert route.call_count == 1 + 4


def test_single_attempt_is_per_thread(settings, clock, rng, mock):
    settings.max_failures = 99
    route = mock.get(f"{ABR}/api/x").respond(500)
    h = make(settings, clock, rng)
    failed: list[int | None] = []

    def other():
        try:
            h.get(f"{ABR}/api/x")
        except FetchFailed as e:
            failed.append(e.status)

    with h.single_attempt():
        t = threading.Thread(target=other)
        t.start()
        t.join()
    assert failed == [500]
    assert route.call_count == 4  # the other thread retried as usual


def test_fetch_failed_keeps_the_last_status(settings, clock, rng, mock):
    settings.max_failures = 99
    mock.get(f"{ABR}/api/x").mock(side_effect=[httpx.Response(500)] * 3 + [httpx.Response(502)])
    with pytest.raises(FetchFailed) as e:
        make(settings, clock, rng).get(f"{ABR}/api/x")
    assert e.value.status == 502


def test_fetch_failed_after_transport_errors_has_no_status(settings, clock, rng, mock):
    settings.max_failures = 99
    mock.get(f"{ABR}/api/x").mock(side_effect=httpx.ConnectError("boom"))
    with pytest.raises(FetchFailed) as e:
        make(settings, clock, rng).get(f"{ABR}/api/x")
    assert e.value.status is None


def test_single_attempt_honours_retry_after(settings, clock, rng, mock):
    mock.get(f"{ABR}/api/x").respond(503, headers={"Retry-After": "120"})
    mock.get(f"{ABR}/api/y").respond(200, json={})
    h = make(settings, clock, rng)
    with h.single_attempt(), pytest.raises(FetchFailed):
        h.get(f"{ABR}/api/x")
    h.get(f"{ABR}/api/y")  # the next request to the host waits as long as it was asked to
    assert max(clock.sleeps) == pytest.approx(120)


def test_single_attempt_429_moves_the_breaker(settings, clock, rng, mock):
    route = mock.get(f"{ABR}/api/x").respond(429)
    h = make(settings, clock, rng)
    with h.single_attempt():
        for _ in range(settings.max_failures - 1):
            with pytest.raises(FetchFailed):
                h.get(f"{ABR}/api/x")
        with pytest.raises(HostTripped):  # the host is limiting us: not the URL's known failure
            h.get(f"{ABR}/api/x")
    assert route.call_count == settings.max_failures


def test_failing_robots_txt_is_retried_and_is_not_the_urls_own_failure(settings, clock, rng):
    with respx.mock(assert_all_called=False) as m:
        robots = m.get(f"{ABR}/robots.txt").respond(503)
        url = m.get(f"{ABR}/api/x").respond(200, json={})
        h = make(settings, clock, rng)
        with h.single_attempt(), pytest.raises(FetchFailed) as e:
            h.get(f"{ABR}/api/x")
    assert (robots.call_count, url.call_count) == (4, 0)
    assert e.value.status is None
