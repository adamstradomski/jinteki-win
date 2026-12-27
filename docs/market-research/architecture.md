# Market Research: architecture

Market Research collects NSG Netrunner Standard tournament results and decklists, keeps them
without personal data, and publishes precomputed card-meta snapshots for a static page on
jinteki.win. Cloudflare is the only hosting: R2 for storage, the CDN for serving. There is no
Worker on the read path and no database in v1.

## 1. System context

```mermaid
flowchart LR
  player([Netrunner player]) -->|reads| site[jinteki.win/market-research<br/>static page]
  site -->|fetches JSON| data[(data.jinteki.win<br/>published snapshots)]
  maint([Maintainer]) -->|schedules, reads quality report| mr[Market Research<br/>batch runner]
  mr -->|polite HTTPS| abr[AlwaysBeRunning.net<br/>results, claims]
  mr -->|polite HTTPS| cobra[NSG Cobra<br/>pairings, registered decks]
  mr -->|polite HTTPS| nrdb[NetrunnerDB<br/>catalog, decklists]
  mr -->|S3 API| data
```

- Sources are read only through their public, anonymous interfaces, at a fixed polite rate, within
  a per-run budget, obeying robots.txt. Nothing authenticates to them.
- Readers never reach the pipeline; they only get static JSON from the CDN.

## 2. Containers

```mermaid
flowchart TB
  subgraph host[Maintainer's machine]
    sched[cron / Task Scheduler] -->|docker run --rm --read-only| runner[market-research image<br/>Python 3.12, DuckDB]
  end
  subgraph cf[Cloudflare]
    src[(R2 mr-source<br/>scrubbed source records JSON)]
    can[(R2 mr-canonical<br/>canonical Parquet + state/)]
    pub[(R2 mr-published<br/>manifest + v=…/ snapshots)]
    cdn[CDN custom domain<br/>data.jinteki.win, read-only]
    pages[jinteki.win Worker static assets<br/>public/market-research/]
  end
  runner -->|put/get| src
  runner -->|put/get| can
  runner -->|put| pub
  pub --> cdn
  browser[Browser] --> pages
  browser -->|manifest.json, slices| cdn
```

- **Batch runner:** one Docker image with CLI commands. It keeps **no state on local disk** between
  runs: every run loads the frontier and canonical Parquet from R2 into an in-memory DuckDB, merges
  the new data and writes the files back. One maintainer, runs never overlap, so there is no locking.
- **R2 buckets:** `mr-source` (source records, rewritten only when their hash changes),
  `mr-canonical` (tables and `state/`), `mr-published` (served read-only on `data.jinteki.win`).
- **The page** is plain HTML, CSS and ES modules in `public/market-research/` (`app.js` and what it
  imports: `data.js` for the arithmetic, `charts.js`, `table.js`, `combo.js`, `dom.js`, `format.js`),
  served with the rest of jinteki.win by its existing Worker as static assets (no code runs for
  these paths).

## 3. Pipeline components

```mermaid
flowchart LR
  subgraph ingest[ingest]
    fr[Frontier<br/>frontier.py] --> loop[Ingestor<br/>one worker per host]
    loop --> abrc[ABR client] & cobc[Cobra client] & nrdc[NRDB client]
    abrc & cobc & nrdc --> ph[PoliteHttp<br/>allowlist · token bucket · backoff<br/>breaker · budget · size cap · robots · conditional]
    abrc & cobc & nrdc --> scrub[Records + scrub<br/>allowlist models · drift · quarantine]
  end
  scrub --> os[ObjectStore<br/>R2 / Local]
  os --> norm[normalize<br/>link · decks · games · legality]
  norm --> os
  os --> met[metrics<br/>additive counts in DuckDB]
  met --> pubc[publish<br/>slices · JSON Schema · sanity checks<br/>v=…/ then manifest]
  pubc --> os
```

| Module | Responsibility |
|---|---|
| `http.py` | The only HTTP layer: host allowlist (also for redirects), one request in flight per host, jittered interval (ABR 1/2 s, Cobra 1/2 s, NRDB 1/s), `Retry-After`, exponential backoff capped at 5 min, circuit breaker after 5 consecutive failures, per-host budget, 10 s/30 s timeouts, 5 MB cap, robots.txt (cached 24 h), ETag/Last-Modified. Clock and sleep are injected. |
| `sources/` | Build URLs from constants and strictly parsed IDs, parse responses into records. |
| `records.py`, `scrub.py` | Allowlisted record models; drift warnings (names only); quarantine. |
| `frontier.py` | Scheduling: fixed intervals for discovery, decaying intervals with age ceilings (daily < 14 days, weekly < 3 months, monthly < 1 year, then frozen), fetch-once items, change signals, priority by tier and size. |
| `ingest.py` | Discovery (ABR lists, Cobra index, catalogs, NRDB by day), handlers per item kind, rounds across hosts in parallel, periodic flush (every 100 items or 5 minutes, and on any exit). |
| `normalize.py`, `catalog.py` | Canonical tables, Cobra↔ABR linking, deck precedence and comparison, game derivation, Standard and ban-list resolution, legality. |
| `metrics.py` | Additive counts per side, ban list, tier group, month and card; identity counts; baselines. |
| `publish.py` | Every slice, the catalog and the quality report; JSON Schema validation and sanity checks; parallel upload of `v=…/` (immutable), then `manifest.json` (60 s) once every file is stored. |
| `runner.py`, `cli.py` | `run-all`, `backfill` phases and `--plan`, exit codes, run summary. |
| `storage.py` | `ObjectStore` with `R2ObjectStore` and `LocalObjectStore`; nothing else touches storage. |
| `config.py`, `clock.py`, `logs.py`, `db.py` | Settings from environment variables and the tier mapping; the injectable clock; JSON logs with secret redaction and the run log upload; DuckDB bulk inserts. |
| `testing.py`, `fixtures_refresh.py` | The fixture transport behind `--fixtures` and the tests; `fixtures refresh`, the manual capture of one live tournament. |

**A normal run** (`run-all`) makes about 100–250 requests in a few minutes: three ABR list checks at
most, the Cobra index until the first known tournament, conditional catalog checks, NRDB by-day for
yesterday and today, then whatever the frontier says is due, highest priority first, until each
host's budget (400) is spent. If a host trips its breaker the run still normalizes and publishes and
exits with code 2.

A `run-all`, request by request. The three hosts run at the same time, one thread each, so the
three ingest blocks overlap; the order inside each is the order of the frontier (priority first).
Every request is one `http_request` log line, and every source record written is a `put` to
`mr-source`.

```mermaid
sequenceDiagram
  autonumber
  participant R as Runner (run-all)
  participant C as R2 mr-canonical
  participant S as R2 mr-source
  participant ABR as alwaysberunning.net
  participant CO as tournaments.nullsignal.games
  participant N2 as netrunnerdb.com
  participant N3 as api.netrunnerdb.com
  participant P as R2 mr-published

  R->>C: get state/frontier.parquet, state/known_5xx.json,<br/>state/cobra_abr_codes.json, state/ingest_quality.json
  Note over R: seed: the list, index and catalog items every run needs
  R->>C: get state/robots/{host}.json (fetched again after 24 h)
  opt robots.txt cache expired
    R->>ABR: GET /robots.txt (likewise on the other three hosts)
  end

  par AlwaysBeRunning (2 s apart)
    R->>ABR: GET /api/tournaments?concluded=1&approved=1&desc=1&start={today-60d}
    opt sweep due (weekly)
      R->>ABR: GET /api/tournaments?…&start={today-365d}&end={today-60d}
    end
    opt full list due (monthly)
      loop pages of 200, until a short page
        R->>ABR: GET /api/tournaments/results?limit=200&offset={n}
      end
    end
    R->>S: put abr/tournament/{id}.json (new or changed events)
    loop every due abr:entries:{id}
      R->>ABR: GET /api/entries?id={id}
      R->>S: put abr/entries/{id}.json
    end
  and Cobra (2 s apart)
    R->>CO: GET /api/v1/public/{formats | tournament_types | deckbuilding_restrictions} (weekly)
    loop index pages, newest first, until a known tournament
      R->>CO: GET /api/v1/public/tournaments?page[number]={n}&page[size]={size}&sort=-id
    end
    R->>S: put cobra/tournament/{id}.json (index metadata)
    loop every due cobra:tournament:{id}
      R->>CO: GET /tournaments/{id}.json (NRTM results, If-None-Match)
      R->>S: put cobra/tournament/{id}.json
    end
    loop every due cobra:settings:{id} (decks not public yet)
      R->>CO: GET /api/v1/public/tournaments/{id} (If-None-Match)
    end
    loop every due cobra:deck:{id}:{player} (decks public, event over)
      R->>CO: GET /tournaments/{id}/players/{player}/view_decks (HTML)
      R->>S: put cobra/deck/{id}/{player}-{side}.json
    end
  and NetrunnerDB (1 s apart)
    R->>N3: GET /api/v3/public/{card_sets | restrictions | formats | snapshots}?page[number]={n} (conditional)
    opt new sets or ban lists, or first run
      R->>N3: GET /api/v3/public/{cards | printings}?page[number]={n}
    end
    loop yesterday, today, and days around events with decklists
      R->>N2: GET /api/2.0/public/decklists/by_date/{yyyy-mm-dd} (If-Modified-Since)
      R->>S: put nrdb/decklists/by_date/{date}.json
    end
    loop every decklist not in a by_date file
      R->>N2: GET /api/2.0/public/decklist/{id}
    end
    loop every private deck shared on ABR or Cobra
      R->>N2: GET /api/2.0/public/deck/{uuid}
    end
  end
  Note over R: each host stops at its budget (400), or when its breaker trips
  R->>C: put state/frontier.parquet, state/known_5xx.json, links, quality<br/>(every 100 items or 5 min, and at the end)

  R->>C: get state/source_cache.parquet (normalize)
  R->>S: list every source record, get only those whose ETag changed
  R->>C: put state/source_cache.parquet, tables/{tournament, entry, game, deck, deck_card}.parquet
  R->>C: get tables/… (compute)
  R->>P: put v={version}/… (every slice, the catalog, quality/report.json)
  R->>P: put manifest.json (last: the new version goes live)
  R->>R: log http_endpoint_report, run_summary
  R->>C: put logs/{date}/{start}-run-all.jsonl.gz
```

**The initial load** (`backfill`) runs without a per-run budget at the same per-host rates: Phase 0
lists (ABR results in pages of 200, the Cobra index, the catalog, every NRDB by-day file in the
window), then Phase 1 (last 3 months, all tiers), Phase 2 (older, Megacity+), Phase 3 (the rest),
publishing after each phase. Items already done are skipped, so an interrupted backfill resumes.
`backfill --plan` makes only the listing requests and prints per-host request counts and durations.

## 4. Serving path

```mermaid
sequenceDiagram
  participant B as Browser
  participant S as jinteki.win (static)
  participant D as data.jinteki.win (CDN → R2 mr-published)
  B->>S: GET /market-research/ (HTML, CSS, JS, design system)
  B->>D: GET /manifest.json (max-age=60)
  D-->>B: version, base_path, paths, restrictions, tiers, months
  B->>D: GET v=…/catalog/cards.json (immutable)
  B->>D: GET v=…/meta/{side}/{restriction}/{tier}/summary.json
  B->>D: GET …/identities.json
  Note over B: trends.json only when a trend, a custom period or a card detail needs it
  B->>D: GET v=…/meta/{side}/{restriction}/{tier}/trends.json
  B->>D: GET v=…/quality/report.json (footer)
```

- Slice paths are deterministic, so the page builds them from the manifest alone.
- Version directories are immutable and cached for a year; only the manifest has a short TTL, and it
  is uploaded last, so a reader never sees a half-published version.
- `data.jinteki.win` must send `Access-Control-Allow-Origin: https://jinteki.win` (an R2 CORS rule),
  because the page's origin differs from the data host. See [operations.md](operations.md).
- All arithmetic for custom periods, merged tiers and card details is in `public/market-research/data.js`,
  which is tested with `node --test` against the pipeline's golden snapshot.

## Repository layout note

The brief describes a `site/` tree. This repository serves the site from `public/` (the existing
Worker's static-asset directory), so the page lives in `public/market-research/` and the design
system files in `public/shared/jw/`; the landing page (`public/index.html`) links to it, and the Log Analyzer
(`public/log-analyzer/index.html`) gains only a footer link. CI path filters use those paths.
