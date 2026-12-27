# jinteki.win

Netrunner tools on [jinteki.win](https://jinteki.win/). The landing page at `/` links to all four:

- **Log Analyzer** (`/log-analyzer/`, called Trace until it moved from `/trace/`): a single-page, client-side analyzer for [jinteki.net](https://jinteki.net) games, described below.
- **Market Research** (`/market-research/`): card meta from NSG Netrunner Standard tournaments. See [docs/market-research/](docs/market-research/).
- **Cobra Bot** (`/cobra-bot/`): a static page about the Cobra Discord bot, described below.
- **Trace 5** (`/trace-5/`): a quiz about Polish Netrunner players, in English and Polish, described below.

Log Analyzer: Paste (or bookmarklet-import) a finished game's chat log and get parsed stats, per-turn charts, and a per-card credit/cost breakdown — no server, no accounts, nothing leaves your browser unless you explicitly opt in.

**Live site:** [jinteki.win](https://jinteki.win/), Log Analyzer at [jinteki.win/log-analyzer/](https://jinteki.win/log-analyzer/)

## Features

- **Log parsing** — paste the log text from the jinteki.net chat panel and parse it into structured turn-by-turn data.
- **Browser bookmarklet** — drag a bookmarklet into your bookmarks bar; on any finished jinteki.net game, one click extracts the log and opens it here already parsed, no copy/paste.
- **Game summary & stats** — turns played, credits, draws, runs, installs, and other per-player totals.
- **Achievements** — per-player Corp/Runner achievements for the game (e.g. won without clicking for credits, flatline and mill wins, comebacks from 0–6), shown as tags next to the chat badges in the game summary with the description on hover. Defined in one `ACHIEVEMENTS` list in `public/log-analyzer/parser.js`.
- **Charts** — agenda points, net credits gained per turn, credit pool over time, cards in hand, and cumulative cards drawn, plotted both by each player's own turn number and on a shared/interleaved turn-order axis.
- **Per-card tables** — credits gained/spent and net value attributed to each installed card, plus operations/events, with a flagged-lines list for anything the parser couldn't confidently resolve.
- **Share link** — compresses the pasted log and encodes it into a URL fragment (`/log-analyzer/#log=...`) so a whole game can be shared as a link. The log never touches a server; only whoever has the link can decode it in their own browser.
- **Report a bug** — copies a report template, including an auto-generated share link to the log that triggered the problem, to paste into a Discord message to `inermis`.
- **Optional short links** — opt-in only; unlike the plain share link, this stores the encoded log on jinteki.win's own shortener (`src/`, run by the site's Cloudflare Worker) and returns a `jinteki.win/s/<id>` link.

## Privacy

Everything runs client-side. Nothing about a pasted log is uploaded anywhere unless you explicitly click "Shorten link", which is called out in the UI and in the page footer.

## Development

The Log Analyzer is plain static files with no build step, no dependencies, and no package manager: the markup in `public/log-analyzer/index.html`, its styles in `public/log-analyzer/style.css`, the log parser in `public/log-analyzer/parser.js` (no DOM access; it exposes `globalThis.LogParser`) and the rendering and page wiring in `public/log-analyzer/app.js`, plus two tiny scripts that must run before first paint, `theme-init.js` and `hash-overlay.js`. The two built-in example logs are in `examples.js`, which `app.js` loads with a `<script>` tag only when an example button is clicked. All of them are classic scripts, not ES modules, and nothing is fetched, so the page also works opened as a local file. Like the other pages, its Content Security Policy forbids inline scripts, `on…=` attributes and `style` attributes (setting `element.style` from script is fine), so keep script and styles in those files and use classes or the `hidden` attribute. Everything taken from a log (player names, card names, whole lines) is untrusted, because anyone can craft a `#log=` link: pass it through `esc()` (or `fmt()`) before it goes into `innerHTML`, or use `textContent`. To work on it locally, open it in a browser, or serve `public/` with any static file server. The parser has golden tests: `node --test test/log-analyzer/*.test.mjs` parses every `test/*.log` and both example logs and compares the result with `test/log-analyzer/golden/`; when a parser change is meant to change the output, rerun it with `UPDATE_GOLDEN=1` and review the golden diff (`.gitattributes` keeps the golden files LF, so they also match on a Windows checkout). The same command runs `parser-cases.test.mjs` (short hand-written logs: the timestamped and bookmarklet paste formats, rare line kinds, bad input) and `achievements.test.mjs` (every achievement on hand-built parse results); add a case there for behaviour the golden logs don't show. Market Research loads as ES modules, so serve `public/` for it.

The Log Analyzer used to live at `/`, then at `/trace/`. Old share links, bookmarks and installed bookmarklets still point at both, so `public/home.js` forwards any `#log=` hash on the landing page to `/log-analyzer/` before it paints, and `public/_redirects` redirects `/trace` and everything under it (the browser carries the `#log=…` part over, since it never reaches the server). Keep both in place. `_redirects` works on Cloudflare and in `wrangler dev`, not on a plain static file server.

The pages' look comes from the jinteki.win design system, copied into `public/shared/jw/` (shared with the Market Research page): `tokens.css` (colours per theme, generated from `tokens.json` by `build-tokens.mjs`; don't edit it by hand), `bundle.css` (font stacks, shapes and components) and `bundle.js` (`window.JW`: theme switching, loading only the active theme's Google Fonts (again when the theme changes), resolved chart colours and `enablePanelCollapse()` for panels with a `.collapse-icon` button). The header offers four theme families (Beanstalk, Ice Wall, Console, Night City) and a separate Dark | Light toggle; the choices are saved in `localStorage['jw-theme']` and `localStorage['jw-mode']`, and with no saved mode the page follows the system's light/dark setting. Style new UI with the tokens (`var(--panel)`, `var(--accent)` …) and the `.btn` / `.btn.secondary` classes rather than hex values, so it follows the theme.

Real and synthetic game logs with their expected results are in `test/` (see `test/README.md`). To test a change, paste one of those or one of the two built-in example logs (via the "Log example 1/2" buttons) and confirm the parsed output looks right, or use `/code-review` / `/simplify` if you're using Claude Code against this repo.

### Commands

Run from the repository root. The Market Research pipeline has its own CLI, documented in [market-research/README.md](market-research/README.md#cli).

| Command | What it does |
|---|---|
| `npx serve public` (or any static file server with `public/` as its root) | Serves the site locally. Every page loads its files by relative path; Market Research and Trace 5 need a server because they load as ES modules, while the Log Analyzer and the landing page also work opened as files. |
| `npm install` | Installs Wrangler, the only dependency (needs Node.js 22 or newer). |
| `npm run build` | The Workers Builds step: `scripts/render-config.mjs` renders `wrangler.toml` from `wrangler.template.toml` and the build variables, then `scripts/stamp-build.mjs` stamps the build time (Warsaw time) and commit (`WORKERS_CI_COMMIT_SHA`, else `git rev-parse HEAD`) into the Log Analyzer's footer. Don't commit the stamped page. Exits `1`, writing nothing, when a variable is missing or empty, or invalid: `WORKERS_DEV` not `true`/`false`, `ROUTES` not a TOML array, `RETENTION_DAYS` not a positive whole number, or another value holding a quote, backslash or line break. `stamp-build.mjs` alone exits `1` if the footer has no `Build:` text. |
| `npx wrangler dev` | Runs the Worker locally (site plus shortener) after `npm run build` has rendered `wrangler.toml`. |
| `npx wrangler deploy` | The Workers Builds deploy step. |
| `node public/shared/jw/build-tokens.mjs` | Regenerates `public/shared/jw/tokens.css` from `tokens.json` (`npm test` fails if the committed file differs). |
| `npm test` | Runs every Node test: `test/**/*.test.mjs` (the Worker, the Log Analyzer, Trace 5, the build scripts and any new suite there) and `market-research/tests/ui/*.test.mjs`. No `npm install` needed, but it needs Node.js 22 or newer: older versions don't expand the globs and find no tests. |
| `node scripts/build-bookmarklet.mjs` | Rebuilds the Log Analyzer bookmarklet from `public/log-analyzer/bookmarklet.src.js` into the `#bookmarkletBtn` href in `public/log-analyzer/index.html`; `--check` fails if the href is out of date (run in CI). Exit codes: `0` up to date or rewritten, `1` out of date with `--check` (or the built href lacks the production URL), `2` no `#bookmarkletBtn` href found. |
| `node --test test/worker/*.test.mjs` | Unit tests for the link shortener Worker in `src/`, with in-memory fakes for D1 and the other bindings (also run in CI). |
| `node --test test/log-analyzer/*.test.mjs` | The Log Analyzer's parser tests: the golden files (`UPDATE_GOLDEN=1` rewrites them), the hand-written log cases and the achievements (also run in CI). |
| `node --test test/trace-5/*.test.mjs` | Trace 5's tests, with made-up players: the page's texts in every language, the content security policy, loading and checking the data, the language choice and the game rules. |
| `node scripts/check-trace5-data.mjs <folder>` | Checks the Trace 5 data before it is uploaded: every player and fact in every language, the same numbers in translations, no repeated nicknames. Exit codes: `0` fine, `1` problems (listed), `2` no folder given. |
| `node --test test/scripts/*.test.mjs` | Tests for the build scripts (`render-config`, `stamp-build`, `build-bookmarklet`, `build-tokens`); each runs a copy of its script in a temporary directory, so the repo is never touched. Also checks that `tokens.css` is what `build-tokens.mjs` generates. |
| `node --test market-research/tests/ui/*.test.mjs` | Tests the Market Research page's data module against the pipeline's reference snapshot (also run in CI). |

## Deployment

The site runs on one Cloudflare Worker per environment, built from this repo with Workers Builds:

- `public/` holds the static site, served directly as Worker static assets.
- `src/` is the Worker code for the link shortener: `POST /api/shorten` creates a short link, `GET /s/<id>` redirects to `/log-analyzer/#log=<payload>`, and a daily cron (`17 3 * * *`) deletes links not opened for `RETENTION_DAYS` days (a build variable; a value that isn't a positive whole number makes the cron log an error and delete nothing). Only these paths run code.
- `schema.sql` is the D1 schema; each environment has its own database. It only uses `IF NOT EXISTS`, so re-running it on an existing database adds anything new (such as the `idx_links_created_at` index the daily cap uses): `npx wrangler d1 execute <D1_NAME> --remote --file schema.sql`.
- `public/_headers` adds security headers (`nosniff`, no framing, HSTS, Referrer-Policy) to every static file; `src/index.js` sets the same ones on the shortener's responses, which `_headers` doesn't reach. Each page sets its own Content-Security-Policy in a `<meta>` tag; it must allow `https://static.cloudflareinsights.com` in `script-src` and `https://cloudflareinsights.com` in `connect-src`, or the Cloudflare Web Analytics beacon that Cloudflare injects is blocked.

Production (`jinteki-analyzer`, from `main`) serves jinteki.win; the test Worker (`jinteki-analyzer-test`) is an identical copy with its own database on its workers.dev URL.

The repo is public, so account details aren't committed. `wrangler.toml` is generated at build time from `wrangler.template.toml` by `scripts/render-config.mjs`, using each Worker's build variables (Settings → Build → Variables and secrets). The build fails if any are missing. The same build step stamps the footer's build time and commit (`scripts/stamp-build.mjs`); the committed page just says `Build: dev`.

| Variable | Meaning |
|---|---|
| `WORKER_NAME` | Worker name; must match the Worker being built |
| `WORKERS_DEV` | `true` or `false`: serve on the workers.dev subdomain |
| `ROUTES` | TOML array of routes or custom domains, or `[]` |
| `RETENTION_DAYS` | Delete short links not opened for this many days |
| `D1_NAME`, `D1_ID` | D1 database for this environment |
| `RL_CREATE_NS`, `RL_MISS_NS` | Rate-limit namespace IDs (unique per environment) |

Build settings: root directory `/`, build command `node scripts/render-config.mjs`, deploy command `npx wrangler deploy`.

Short links accept only this site's log payloads (never arbitrary URLs), are created only from the site's own origin, are at most 32K characters (a long real game compresses to about 6K), are rate-limited per IP and capped at 1,000 new links a day site-wide (`DEFAULT_DAILY_CREATE_LIMIT` in `src/create.js`), and identical logs reuse the same link. Stay on the Workers Free plan: if a daily limit is reached, requests fail until the reset instead of being billed, and the site falls back to the long share link.

### Release process

Two branches deploy, each to its own Worker, through Workers Builds on every push. GitHub Actions
only run tests; they never deploy.

| Branch | Worker | Serves |
|---|---|---|
| `test` | `jinteki-analyzer-test` | its workers.dev URL |
| `main` | `jinteki-analyzer` | jinteki.win (production) |

1. Work on a feature branch, then merge it into `test` and push. Workers Builds deploys the test
   Worker; check the change there.
2. When it is right, fast-forward `main` to `test` and push (`git push origin test:main`, or merge
   `test` into `main`). Workers Builds deploys production. Nothing reaches jinteki.win without
   going through `test` first.

**Both environments read the same Market Research data.** There is one pipeline and one published
bucket: the test page and the production page both load their snapshots from `data.jinteki.win`
(the test Worker's origin must be in the bucket's CORS policy, see
[operations](docs/market-research/operations.md#custom-domain-and-cache-rules)). There is no test
data set, and publishing is not tied to a branch: a snapshot goes live for both environments as
soon as `compute` or `run-all` runs with an image built from the new pipeline code. Only the short
links differ: each Worker has its own D1 database.

So a change to the snapshot must work with both pages at once:

- Keep it additive: new fields, and new columns at the end of `trends.json` rows. The page in
  production (older code) must keep working on the new data, and the new page must keep working on
  the data published before it (show nothing new rather than fail). A change that can't be
  additive needs a new schema major version (`mr.summary/2` and so on).
- Release such a change in this order: push to `test` and check the test page on the current data;
  rebuild the image and publish (`docker build`, then `compute`, see
  [operations](docs/market-research/operations.md)); check the test page on the new data and
  jinteki.win still working; then push `main`.

To undo a release, revert on the branch and push (or roll back the deployment in the Cloudflare
dashboard). To undo a data change, run `compute` with the previous image: it publishes a new
version computed with the old code. Older versions stay in the bucket for 14 days.

## Market Research

`/market-research/` is a second page: tournament card meta (most played cards, trends, winrates, top-cut conversion) for NSG Netrunner Standard, built from [AlwaysBeRunning.net](https://alwaysberunning.net), NSG Cobra and NetrunnerDB data. The page lives in `public/market-research/` and reads precomputed snapshots from `data.jinteki.win`; the batch pipeline that builds them is in [`market-research/`](market-research/README.md), with docs in [`docs/market-research/`](docs/market-research/architecture.md).

## Cobra Bot

`/cobra-bot/` is a static page (no JavaScript beyond the theme controls) that introduces the Cobra Discord bot: its `/cobra standings`, `/cobra pairings`, `/cobra top-cut`, `/cobra bracket` and `/cobra player` commands, an example reply (`standings.webp`) and the [invite link](https://discord.com/oauth2/authorize?client_id=837045273128861727). The bot itself is a separate project (`cobra-bot-lambda`); when its commands change, update `public/cobra-bot/index.html` to match.

## Trace 5

`/trace-5/` is a quiz: guess one of the Polish Netrunner players from up to five facts, revealed one at a time; a hit scores 5 points after the first fact, down to 1 after the fifth. The result is split by era (`ERAS` in `game.js`), with the decoys in the last one, shown as players who scored 0. Everything runs in the browser; the game in progress is saved in `localStorage['jw-trace5']`. In `public/trace-5/`, the rules are in `game.js`, the languages in `i18n.js`, the data source and its checks in `data.js` (none of them touches the DOM), the rendering in `app.js` and the page's own texts in `content/ui.<language>.json`.

**The players and their facts are not in this repo, which is public: never commit them, or quote them in code, tests, docs or commit messages.** They are three files in the `trace-5/` folder of the `mr-published` R2 bucket, served from `https://data.jinteki.win/trace-5/` (anyone with the address can still read them):

| File | What it holds |
|---|---|
| `players.json` | Shared by all languages: `players` (each with `nick` and `aliases`, other accepted spellings, and `era`: when they joined the scene, judged by their first known tournament, published deck or account: `pioneers` before 2016, `twilight` for 2016–2018, `newwave` since 2019), `decoys` (made-up answers for the list), `version` and `updated` (`YYYY-MM-DD`) |
| `facts.<language>.json` | Five facts for each `nick`, from the hardest (5 points) to the easiest (1 point) |

On `localhost` and `127.0.0.1` the page reads `public/trace-5/data/` instead, so copy the three files there for a local preview. Git ignores that folder and those file names, and `public/.assetsignore` keeps the folder out of a manual deploy; preview with a static file server, since `wrangler dev` leaves it out too. When the data can't be loaded or is incomplete, the page says so and offers to try again; the saved game is kept.

The page opens in the language from `?lang=pl` / `?lang=en`, else the last one chosen (`localStorage['jw-lang']`), else the browser's, else English. Changing the language keeps the game.

- **To change the data**, edit your copy outside the repo and set `updated`. Polish is the original; keep names of decks, cards, identities and tournaments as they are, and avoid gendered pronouns for players in English. Then run `node scripts/check-trace5-data.mjs <folder>` and upload each file: `npx wrangler r2 object put mr-published/trace-5/<file> --remote --file <folder>/<file> --content-type application/json --cache-control "public, max-age=300"`. No deploy is needed.
- **To add a language**, add it to `LANGUAGES` in `i18n.js`, create its `ui` file (`npm test` lists whatever is missing) and upload its `facts` file before deploying.
- **To remove a player who asks for it** (the footer asks them to message `inermis` on Discord), delete them from `players.json` and every `facts.*.json`, and upload. A saved game with that player starts over.
- The bucket's CORS policy must allow the page's origin, for the test Worker too: see [operations](docs/market-research/operations.md#custom-domain-and-cache-rules).

## Support

If this tool is useful to you, consider [supporting it on Ko-fi](https://ko-fi.com/inermis2020).

## Reporting issues

Message `inermis` on Discord: bugs, ideas, and requests to change or remove content (such as a Trace 5 entry). For a problem with a game log, use the "Report a bug" button in the log analyzer: it copies a template and a share link to the log in question.
