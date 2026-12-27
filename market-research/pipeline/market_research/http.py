"""PoliteHttp: the one HTTP layer every source client uses.

Host allowlist, one request in flight per host, a jittered per-host interval, Retry-After and
exponential backoff, a per-run circuit breaker and request budget, a response size cap,
robots.txt, and conditional requests. Every request is logged (`http_request`) and timed per
endpoint (`endpoint_stats`).
"""

from __future__ import annotations

import json
import random
import re
import threading
import urllib.robotparser
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from email.utils import parsedate_to_datetime
from urllib.parse import urljoin, urlsplit

import httpx

from market_research import logs
from market_research.clock import Clock
from market_research.config import ALLOWED_HOSTS, HOST_GROUP, Settings
from market_research.storage import ObjectStore

log = logs.get("market_research.http")

MAX_REDIRECTS = 3
MAX_ATTEMPTS = 4
ROBOTS_AGENT = "MarketResearch"


class HttpError(Exception):
    """Base class for PoliteHttp errors."""


class RequestRefused(HttpError):
    """The URL is off the allowlist, disallowed by robots.txt, or redirects off-host."""


class BudgetExhausted(HttpError):
    """The per-run request budget for this host is spent."""


class HostTripped(HttpError):
    """The circuit breaker stopped this host for the rest of the run."""


class ResponseTooLarge(HttpError):
    """The response exceeded the size cap and was aborted."""


class FetchFailed(HttpError):
    """Retries were exhausted without tripping the breaker. `status` is the last response's status,
    or None when the last attempt got no response (a transport error) or the host's robots.txt could
    not be fetched, so the URL itself was never requested."""

    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


@dataclass
class HttpResult:
    url: str
    status: int
    body: bytes
    headers: dict[str, str]

    @property
    def not_modified(self) -> bool:
        return self.status == 304

    @property
    def etag(self) -> str | None:
        return self.headers.get("etag")

    @property
    def last_modified(self) -> str | None:
        return self.headers.get("last-modified")

    def json(self) -> object:
        return json.loads(self.body)


@dataclass
class HostStats:
    requests: int = 0
    not_modified: int = 0
    failures: int = 0
    consecutive_failures: int = 0
    tripped: bool = False
    budget_exhausted: bool = False


@dataclass
class EndpointStats:
    """Every request to one endpoint (see endpoint_of) in this run, timed from sending to the last
    byte, without the politeness wait. `errors` counts 5xx, 429, transport errors and responses
    aborted over the size cap."""

    calls: int = 0
    errors: int = 0
    total_s: float = 0.0
    min_s: float = 0.0
    max_s: float = 0.0

    def add(self, seconds: float, *, error: bool) -> None:
        self.min_s = seconds if self.calls == 0 else min(self.min_s, seconds)
        self.max_s = max(self.max_s, seconds)
        self.calls += 1
        self.total_s += seconds
        if error:
            self.errors += 1

    def merge(self, other: EndpointStats) -> None:
        if other.calls == 0:
            return
        self.min_s = other.min_s if self.calls == 0 else min(self.min_s, other.min_s)
        self.max_s = max(self.max_s, other.max_s)
        self.calls += other.calls
        self.errors += other.errors
        self.total_s += other.total_s

    def report(self, endpoint: str) -> dict[str, object]:
        return {
            "endpoint": endpoint,
            "calls": self.calls,
            "errors": self.errors,
            "min_ms": round(self.min_s * 1000),
            "avg_ms": round(self.total_s / self.calls * 1000) if self.calls else 0,
            "max_ms": round(self.max_s * 1000),
            "total_s": round(self.total_s, 1),
        }


# A path segment that is a UUID, a date or a number, with an optional file extension (`3879.json`).
# ASCII only: `\d` would also take other scripts' digits. A version such as `2.0` is left alone.
_ID_SEGMENT = re.compile(
    r"(?:(?P<uuid>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"
    r"|(?P<date>[0-9]{4}-[0-9]{2}-[0-9]{2})|(?P<id>[0-9]+))(?P<ext>\.[a-z]+)?",
    re.IGNORECASE,
)


def _segment(seg: str) -> str:
    m = _ID_SEGMENT.fullmatch(seg)
    if m is None:
        return seg
    name = next(k for k in ("uuid", "date", "id") if m.group(k) is not None)
    return f"{{{name}}}{m.group('ext') or ''}"


def endpoint_of(url: str) -> str:
    """The URL with its IDs, UUIDs and dates replaced and its query left out, so every request
    to the same endpoint counts together: `tournaments.nullsignal.games/tournaments/{id}.json`."""
    parts = urlsplit(url)
    path = "/".join(_segment(s) for s in parts.path.split("/"))
    return f"{(parts.hostname or '').lower()}{path}"


@dataclass
class _HostState:
    lock: threading.Lock = field(default_factory=threading.Lock)
    next_at: float = 0.0
    stats: HostStats = field(default_factory=HostStats)
    endpoints: dict[str, EndpointStats] = field(default_factory=dict)
    # Per host, not per group: hosts sharing a politeness group have their own robots.txt.
    robots: dict[str, tuple[urllib.robotparser.RobotFileParser, float]] = field(default_factory=dict)


def host_group(host: str) -> str:
    try:
        return HOST_GROUP[host]
    except KeyError:
        raise RequestRefused(f"host not on allowlist: {host}") from None


def check_url(url: str) -> tuple[str, str]:
    """Validates a URL against the allowlist and returns (host, group)."""
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    if parts.scheme != "https" or host not in ALLOWED_HOSTS or parts.port not in (None, 443):
        raise RequestRefused(f"refused URL for host {host!r}")
    if parts.username or parts.password:
        raise RequestRefused("credentials in URL")
    return host, host_group(host)


class PoliteHttp:
    def __init__(
        self,
        settings: Settings,
        clock: Clock,
        *,
        rng: random.Random | None = None,
        transport: httpx.BaseTransport | None = None,
        robots_store: ObjectStore | None = None,
        unlimited_budget: bool = False,
    ) -> None:
        self.settings = settings
        self.clock = clock
        self.rng = rng or random.Random()  # noqa: S311 - jitter, not crypto
        self.robots_store = robots_store
        self.unlimited_budget = unlimited_budget
        self._hosts: dict[str, _HostState] = {g: _HostState() for g in set(HOST_GROUP.values())}
        self._local = threading.local()  # per thread: one host group's worker
        self._client = httpx.Client(
            http2=False,
            follow_redirects=False,
            transport=transport,
            timeout=httpx.Timeout(
                connect=settings.connect_timeout_s,
                read=settings.read_timeout_s,
                write=settings.read_timeout_s,
                pool=settings.read_timeout_s,
            ),
            headers={"User-Agent": settings.user_agent, "Accept-Encoding": "gzip"},
        )

    def close(self) -> None:
        self._client.close()

    # ----- public -----

    def stats(self) -> dict[str, HostStats]:
        return {g: s.stats for g, s in sorted(self._hosts.items())}

    def endpoint_stats(self) -> dict[str, EndpointStats]:
        out: dict[str, EndpointStats] = {}
        for state in self._hosts.values():
            with state.lock:
                for ep, s in state.endpoints.items():
                    out.setdefault(ep, EndpointStats()).merge(s)
        return dict(sorted(out.items()))

    @contextmanager
    def single_attempt(self) -> Iterator[None]:
        """Requests made by this thread inside the block are tried once: no retry, no backoff, and a
        failure doesn't count towards the circuit breaker. For URLs already known to fail. A 429 is
        about the host, not the URL, so it still counts; Retry-After delays the host's next request.
        robots.txt is fetched as usual."""
        before = getattr(self._local, "single", False)
        self._local.single = True
        try:
            yield
        finally:
            self._local.single = before

    def is_tripped(self, group: str) -> bool:
        return self._hosts[group].stats.tripped

    def remaining(self, group: str) -> float:
        if self.unlimited_budget:
            return float("inf")
        return self.settings.policy(group).budget - self._hosts[group].stats.requests

    def get(
        self,
        url: str,
        *,
        etag: str | None = None,
        last_modified: str | None = None,
        accept: str = "application/json",
    ) -> HttpResult:
        host, group = check_url(url)
        state = self._hosts[group]
        with state.lock:
            if state.stats.tripped:
                raise HostTripped(group)
            self._check_robots(host, group, state, url)
            headers = {"Accept": accept}
            if etag:
                headers["If-None-Match"] = etag
            if last_modified:
                headers["If-Modified-Since"] = last_modified
            result = self._request_following(url, headers, group, state)
            if result.status == 304:
                state.stats.not_modified += 1
            return result

    # ----- internals -----

    def _request_following(
        self, url: str, headers: dict[str, str], group: str, state: _HostState
    ) -> HttpResult:
        current = url
        single = getattr(self._local, "single", False)
        for _ in range(MAX_REDIRECTS + 1):
            result = self._request_with_retries(current, headers, group, state, single=single)
            if result.status in (301, 302, 303, 307, 308):
                location = result.headers.get("location")
                if not location:
                    return result
                nxt = urljoin(current, location)
                nhost, ngroup = check_url(nxt)
                if nhost != urlsplit(url).hostname:
                    raise RequestRefused(f"cross-host redirect to {nhost}")
                self._check_robots(nhost, ngroup, state, nxt)
                current = nxt
                continue
            return result
        raise RequestRefused("too many redirects")

    def _request_with_retries(
        self, url: str, headers: dict[str, str], group: str, state: _HostState, *, single: bool = False
    ) -> HttpResult:
        attempt = 0
        while True:
            attempt += 1
            retry_after: float | None = None
            try:
                result = self._send(url, headers, group, state, attempt)
            except ResponseTooLarge:
                raise
            except httpx.TransportError as e:
                log.warning(
                    "http_transport_error", host_group=group, url=url, attempt=attempt, error=type(e).__name__
                )
                result = None
            if result is not None and result.status < 500 and result.status != 429:
                state.stats.consecutive_failures = 0
                return result
            if result is not None:
                retry_after = self._retry_after(result.headers.get("retry-after"))
                log.warning(
                    "http_retryable_status", host_group=group, url=url, attempt=attempt, status=result.status
                )
            state.stats.failures += 1
            status = result.status if result is not None else None
            if single and retry_after is not None:
                pause = min(retry_after, self.settings.backoff_cap_s)
                state.next_at = max(state.next_at, self.clock.monotonic() + pause)
            if single and status != 429:
                raise FetchFailed(f"{group}: single attempt failed for {url}", status)
            state.stats.consecutive_failures += 1
            if state.stats.consecutive_failures >= self.settings.max_failures:
                state.stats.tripped = True
                log.error("circuit_breaker_tripped", host_group=group, url=url)
                raise HostTripped(group)
            if single:
                raise FetchFailed(f"{group}: single attempt failed for {url}", status)
            if attempt >= MAX_ATTEMPTS:
                raise FetchFailed(f"{group}: retries exhausted for {url}", status)
            backoff = min(self.settings.backoff_base_s * (2 ** (attempt - 1)), self.settings.backoff_cap_s)
            wait = min(retry_after, self.settings.backoff_cap_s) if retry_after is not None else backoff
            self.clock.sleep(wait)

    def _retry_after(self, value: str | None) -> float | None:
        if not value:
            return None
        v = value.strip()
        if v.isdigit():
            return float(v)
        try:
            when = parsedate_to_datetime(v)
        except (TypeError, ValueError):
            return None
        delta = (when - self.clock.now()).total_seconds()
        return max(delta, 0.0)

    def _wait_turn(self, group: str, state: _HostState) -> None:
        if not self.unlimited_budget and state.stats.requests >= self.settings.policy(group).budget:
            state.stats.budget_exhausted = True
            raise BudgetExhausted(group)
        wait = state.next_at - self.clock.monotonic()
        if wait > 0:
            self.clock.sleep(wait)

    def _schedule_next(self, group: str, state: _HostState) -> None:
        pol = self.settings.policy(group)
        factor = 1.0 + self.rng.uniform(-pol.jitter, pol.jitter)
        state.next_at = self.clock.monotonic() + pol.interval_s * factor

    def _send(
        self, url: str, headers: dict[str, str], group: str, state: _HostState, attempt: int = 1
    ) -> HttpResult:
        self._wait_turn(group, state)
        state.stats.requests += 1
        cap = self.settings.max_response_bytes
        started = self.clock.monotonic()
        status: int | None = None
        size = 0
        error: str | None = None
        try:
            with self._client.stream("GET", url, headers=headers) as resp:
                status = resp.status_code
                declared = resp.headers.get("content-length")
                if declared and declared.isdigit() and int(declared) > cap:
                    raise ResponseTooLarge(f"declared {declared} bytes")
                chunks: list[bytes] = []
                for chunk in resp.iter_bytes():
                    size += len(chunk)
                    if size > cap:
                        raise ResponseTooLarge(f"over {cap} bytes")
                    chunks.append(chunk)
                return HttpResult(
                    url=url,
                    status=resp.status_code,
                    body=b"".join(chunks),
                    headers={k.lower(): v for k, v in resp.headers.items()},
                )
        except Exception as e:
            error = type(e).__name__
            raise
        finally:
            self._schedule_next(group, state)
            self._record(url, group, state, attempt, started, status, size, error)

    def _record(
        self,
        url: str,
        group: str,
        state: _HostState,
        attempt: int,
        started: float,
        status: int | None,
        size: int,
        error: str | None,
    ) -> None:
        """One `http_request` debug line and the endpoint's timing. Never raises."""
        try:
            seconds = max(self.clock.monotonic() - started, 0.0)
            endpoint = endpoint_of(url)
            failed = error is not None or status is None or status >= 500 or status == 429
            state.endpoints.setdefault(endpoint, EndpointStats()).add(seconds, error=failed)
            parts = urlsplit(url)
            log.debug(
                "http_request",
                host_group=group,
                method="GET",
                host=parts.hostname,
                path=parts.path + (f"?{parts.query}" if parts.query else ""),
                endpoint=endpoint,
                status=status,
                error=error,
                attempt=attempt,
                bytes=size,
                duration_ms=round(seconds * 1000, 1),
            )
        except Exception as e:  # timing and logging must never fail a request
            log.warning("http_request_log_failed", error=type(e).__name__)

    # ----- robots.txt -----

    def _check_robots(self, host: str, group: str, state: _HostState, url: str) -> None:
        parser = self._robots_for(host, group, state)
        if not parser.can_fetch(ROBOTS_AGENT, url):
            raise RequestRefused(f"disallowed by robots.txt on {host}")

    def _robots_for(self, host: str, group: str, state: _HostState) -> urllib.robotparser.RobotFileParser:
        now_mono = self.clock.monotonic()
        cached = state.robots.get(host)
        if cached is not None and now_mono < cached[1]:
            return cached[0]
        text = self._load_cached_robots(host)
        if text is None:
            text = self._fetch_robots(host, group, state)
        parser = urllib.robotparser.RobotFileParser()
        parser.parse(text.splitlines())
        state.robots[host] = (parser, now_mono + self.settings.robots_ttl_s)
        return parser

    def _robots_key(self, host: str) -> str:
        return f"state/robots/{host}.json"

    def _load_cached_robots(self, host: str) -> str | None:
        if self.robots_store is None:
            return None
        cached = self.robots_store.get_json(self._robots_key(host))
        if not isinstance(cached, dict):
            return None
        fetched = datetime.fromisoformat(str(cached.get("fetched_at")))
        if self.clock.now() - fetched > timedelta(seconds=self.settings.robots_ttl_s):
            return None
        return str(cached.get("body", ""))

    def _fetch_robots(self, host: str, group: str, state: _HostState) -> str:
        url = f"https://{host}/robots.txt"
        try:
            result = self._request_with_retries(url, {"Accept": "text/plain"}, group, state)
        except FetchFailed as e:
            raise FetchFailed(str(e)) from e  # no status: it isn't the answer of the URL asked for
        if result.status == 200:
            text = result.body.decode("utf-8", "replace")
        elif 400 <= result.status < 500:
            text = ""  # no robots.txt: everything allowed
        else:
            text = "User-agent: *\nDisallow: /\n"
        if self.robots_store is not None:
            self.robots_store.put_json(
                self._robots_key(host), {"fetched_at": self.clock.now().isoformat(), "body": text}
            )
        return text
