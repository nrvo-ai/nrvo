# analysis

Market analysis service for the markets Worker: it downloads listings, daily bars, the GSCPI index and what the
SEC says about the listed companies, and serves them point-in-time over signed HTTP from DuckDB.
See `CLAUDE.md` for the rules and `docs/developers/market-analysis-v1.md` for the contract.

## Run

```
cd services/analysis
ANALYSIS_SECRET=... ANALYSIS_MASK_KEY=... ANALYSIS_DATA_DIR=./data uv run uvicorn analysis.app:main --factory --port 8791
```

Or with Docker from the repo root: `docker compose -f compose.market.yaml --env-file .env.market up -d`.

## Environment (`.env.market`, not committed: it holds secrets)

| Variable            | Default  |                                                                           |
| ------------------- | -------- | ------------------------------------------------------------------------- |
| `ANALYSIS_SECRET`   | required | HMAC secret shared with the Worker (`ANALYSIS_SECRET` there too)          |
| `ANALYSIS_MASK_KEY` | required | key for masking replay-window reads                                       |
| `ANALYSIS_DATA_DIR` | `/data`  | catalog, run files and raw archive                                        |
| `PORT`              | `8791`   | listen port (with Docker: the port on the host)                           |
| `RUN_RETENTION`     | `30`     | full runs kept per owner (desk) before pruning; at least 1                |
| `INGEST_INTERVAL_S` | `1.0`    | seconds between two requests to one data source; at least 0.5             |
| `SEC_CONTACT`       | none     | name and contact the SEC asks for in the User-Agent; sent to sec.gov only |
| `FRED_API_KEY`      | none     | key for FRED; sent to api.stlouisfed.org only; no source uses it yet      |

In `.env.market` put a value with spaces, `$` or `#` in single quotes: compose then takes it as it is, and without them it
replaces `$NAME` and drops what follows ` #`. `docker run --env-file` reads the same file differently: it expands and cuts nothing, and
the quotes become part of the value. (Both tested with Compose 5.8.1.)

Without `SEC_CONTACT` the `companies` source asks the SEC nothing and reports itself `unconfigured`.

## Market data

The Worker starts an ingest every weekday night. To start one by hand, ask the running service from its own
host (in Docker: `docker exec market-analysis-1 /app/.venv/bin/python -m analysis.ingest ...`; otherwise
`uv run python -m analysis.ingest ...` with the same environment as the service):

```
python -m analysis.ingest start --symbols AAPL,WMT,BDRY --wait   # listings, GSCPI, these symbols' history and companies
python -m analysis.ingest start --wait                           # update everything already tracked
python -m analysis.ingest start --all                            # every listed symbol (read below first)
python -m analysis.ingest status <ingest id>
```

Prices need the listings of the last session, so leave `listings` in when you name `--sources`.

**Companies** (`companies`, the last source) covers the same symbols as `bars`: the SEC's list of tickers, then for each
company its submissions, their older pages and the headers of its annual reports, for the industry code on the day of
each report. A company is asked about again after 28 days, or when its name or tickers change; a failed answer is
tried again after 28 days, and an address that gave none, or was refused, is asked for after the
rest in the next ingests; the source's message says how many wait. A nightly ingest stops after 900 requests
or 30 minutes and the next one goes on from there. One started by
hand (with `--symbols` or `--all`) goes on until it has everything: for the whole market expect about 120,000 requests, 41 to 50 hours
at one second each (an estimate). Other ingests go first in the meantime. `company.coverage` says how far it is.

**Joins.** When a company changes its name and ticker, the files show one asset leave and another come. The service proposes such pairs
and joins none. Look at them now and then (`company.coverage` counts them) and decide, with the service stopped, because only one process may
have the catalog open:

```
docker compose -f compose.market.yaml --env-file .env.market stop
alias joins='docker compose -f compose.market.yaml --env-file .env.market run --rm analysis /app/.venv/bin/python -m analysis.ingest joins'
joins list                         # names, symbols, days, closes around the change, every doubt, the SEC's number and names of the company
joins confirm OLD NEW --note "..." # one history from today on; --anyway for a pair that is not proposed, --since DAY
                                   # --hide-bars when it refuses because real prices would be left out: it names them
joins reject OLD NEW
joins undo OLD NEW                 # two assets again from today on; reads as of earlier days keep their answers
docker compose -f compose.market.yaml --env-file .env.market up -d
```

Check a proposal against the company's own announcement before you confirm it. When an old id is listed again its join is set aside by
itself: undo it, and when the second id was a temporary symbol, join them the other way round with
`--anyway --hide-bars --since DAY`, the day the old one came back: the temporary one's prices then stand for the days in between. Decisions are in `catalog.duckdb` only, not in `raw/`: a rebuild keeps them, and a lost catalog loses them, so back it up.

A symbol is tracked once an answer of the source for it was loaded, also while it waits for its first bars
because another company had it before: every later ingest updates it. The new id of a pair that nobody has decided is fetched too
when its old id is tracked, so nightly ingests alone bring a rename to `proposed`. Once fetched it stays tracked, whatever you decide. A run shows the data that was there when
it started, so start a run after an ingest to see its data.

**The whole market** (`--all`) is about 13,300 symbols with a pause of one second (`INGEST_INTERVAL_S`) after each
answer: some 5 hours (4.7 when the source answers in 0.25 s, 5.5 at 0.5 s), about 0.8 GB more in `raw/` and 1.2 GB per generation in `market/`. Two generations stay and a third
exists while one is written, and SQL over older runs (`/query`) can keep two copies more, so keep 8 GB free. These figures are estimates from a run of 8 symbols. After that
each night takes about as long (one request per symbol; every 28 days a symbol's answer covers a year instead of a
month, to find what the source changed since), and nightly runs wait for it. It can be stopped and
started again (it resumes), and if the source refuses, start it again later with a new key.

| Source                         | Contract name | Adapter            | Known since                                                                       |
| ------------------------------ | ------------- | ------------------ | --------------------------------------------------------------------------------- |
| Nasdaq Trader symbol files     | `listings`    | `ingest/nasdaq.py` | the files' creation time                                                          |
| Yahoo chart endpoint           | `bars`        | `ingest/yahoo.py`  | the session's date; corrections: the download                                     |
| NY Fed GSCPI (`.xls`, revised) | `drivers`     | `ingest/gscpi.py`  | the download, one vintage per change                                              |
| SEC (EDGAR)                    | `companies`   | `ingest/sec.py`    | the report's acceptance or filing date, the later; company, tickers: the download |

**Survivorship.** Listings are collected from the first ingest on. Companies delisted before it, or
before their own bars were first downloaded, have no price history here, so earlier years hold survivors only;
`ingest.coverage` says so for every year.

### The data folder

`raw/` (every download, unchanged) and `catalog.duckdb` (ids, facts, runs) are what to back up. `market/` is
built from `raw/`: delete it with the service stopped, start the service, and it is built again. So is one
made by a version of the service with other tables or rules; until it is done, market reads answer "being rebuilt" and
runs stay queued. After such an update the service does this by itself, in about 6 minutes at full size (measured on
synthetic data). `docker stop` in the meantime ends in a kill after 10 seconds: that is safe, but the next start begins
the rebuild again. The service upgrades an older catalog at start and leaves a copy in `backups/`.

**Rebuild** also the ingested facts in the catalog, with the service stopped. It builds beside the old stores and
replaces them only when it is complete, so it needs their size again in free space:

```
docker compose -f compose.market.yaml --env-file .env.market stop
docker compose -f compose.market.yaml --env-file .env.market run --rm analysis /app/.venv/bin/python -m analysis.ingest rebuild
docker compose -f compose.market.yaml --env-file .env.market up -d
```

**Restore** `raw/` and `catalog.duckdb` from the same backup, with the service stopped. An older `raw/` beside a newer
catalog is refused. A newer `market/` may stay: the service replaces it at its start.

### Stooq cross-check

Stooq's files are for personal use and only checked against, never loaded:

```
python -m analysis.ingest stooq-import /path/to/d_us_txt.zip   # copies it into raw/, unchanged
python -m analysis.ingest stooq-check --symbols AAPL,WMT       # our fully adjusted closes against Stooq's
```

Both are safe while the service runs. In Docker the path is one inside the container, so copy the file there first:
`docker cp d_us_txt.zip market-analysis-1:/tmp/`, then import `/tmp/d_us_txt.zip` and delete it.

For a symbol that looks wrong it names the days without volume and the dividends and splits at which the two part.
Three known differences, none of them an error of ours (December 2026): Stooq lacks ZIM's dividend of December 2024;
it takes Walmart's dividends of 1986 to 2000 out of the prices more than once; and it leaves out days on which Yahoo
reports no trading and repeats the last price (BDRY in 2018).

## Test

```
uv run ruff check src tests && uv run pytest -q
```
