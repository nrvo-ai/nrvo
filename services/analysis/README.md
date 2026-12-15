# analysis

Market analysis service for the markets Worker: it downloads listings, daily bars and the GSCPI index, and
serves them point-in-time over signed HTTP from DuckDB.
See `CLAUDE.md` for the rules and `docs/developers/market-analysis-v1.md` for the contract.

## Run

```
cd services/analysis
ANALYSIS_SECRET=... ANALYSIS_MASK_KEY=... ANALYSIS_DATA_DIR=./data uv run uvicorn analysis.app:main --factory --port 8791
```

Or with Docker from the repo root: `docker compose -f compose.market.yaml --env-file .env.market up -d`.

## Environment (`.env.market`, not committed: it holds secrets)

| Variable            | Default  |                                                                  |
| ------------------- | -------- | ---------------------------------------------------------------- |
| `ANALYSIS_SECRET`   | required | HMAC secret shared with the Worker (`ANALYSIS_SECRET` there too) |
| `ANALYSIS_MASK_KEY` | required | key for masking replay-window reads                              |
| `ANALYSIS_DATA_DIR` | `/data`  | catalog, run files and raw archive                               |
| `PORT`              | `8791`   | listen port                                                      |
| `RUN_RETENTION`     | `30`     | full runs kept per owner (desk) before pruning; at least 1       |
| `INGEST_INTERVAL_S` | `1.0`    | seconds between two requests to one data source; at least 0.5    |

## Market data

The Worker starts an ingest every weekday night. To start one by hand, ask the running service from its own
host (in Docker: `docker exec market-analysis-1 /app/.venv/bin/python -m analysis.ingest ...`; otherwise
`uv run python -m analysis.ingest ...` with the same environment as the service):

```
python -m analysis.ingest start --symbols AAPL,WMT,BDRY --wait   # listings, GSCPI and these symbols' history
python -m analysis.ingest start --wait                           # update everything already tracked
python -m analysis.ingest start --all                            # every listed symbol (read below first)
python -m analysis.ingest status <ingest id>
```

A symbol is tracked once an answer of the source for it was loaded, also while it waits for its first bars
because another company had it before: every later ingest updates it. A run shows the data that was there when
it started, so start a run after an ingest to see its data.

**The whole market** (`--all`) is about 13,300 symbols at one request a second (`INGEST_INTERVAL_S`): some 4
hours, about 0.8 GB more in `raw/` and 1.2 GB per generation in `market/`. Two generations stay and a third
exists while one is written, so keep 5 GB free. These figures are estimates from a run of 8 symbols. After that
each night takes about as long (one request per symbol), and nightly runs wait for it. It can be stopped and
started again (it resumes), and if the source refuses, start it again later with a new key.

| Source                         | Contract name | Adapter            | Known since                                   |
| ------------------------------ | ------------- | ------------------ | --------------------------------------------- |
| Nasdaq Trader symbol files     | `listings`    | `ingest/nasdaq.py` | the files' creation time                      |
| Yahoo chart endpoint           | `bars`        | `ingest/yahoo.py`  | the session's date; corrections: the download |
| NY Fed GSCPI (`.xls`, revised) | `drivers`     | `ingest/gscpi.py`  | the download, one vintage per change          |

**Survivorship.** Listings are collected from the first ingest on. Companies delisted before it have no
price history here, so earlier years hold survivors only; `ingest.coverage` says so for every year.

### The data folder

`raw/` (every download, unchanged) and `catalog.duckdb` (ids, facts, runs) are what to back up. `market/` is
built from `raw/`: delete it with the service stopped, start the service, and it is built again.
`python -m analysis.ingest rebuild` (service stopped) also rebuilds the ingested facts in the catalog. The
service upgrades an older catalog at start and leaves a copy in `backups/`.

### Stooq cross-check

Stooq's files are for personal use and only checked against, never loaded:

```
python -m analysis.ingest stooq-import /path/to/d_us_txt.zip   # copies it into raw/, unchanged
python -m analysis.ingest stooq-check --symbols AAPL,WMT       # our fully adjusted closes against Stooq's
```

For a symbol that looks wrong it names the days without volume and the dividends and splits at which the two part.
Three known differences, none of them an error of ours (December 2026): Stooq lacks ZIM's dividend of December 2024;
it takes Walmart's dividends of 1986 to 2000 out of the prices more than once; and it leaves out days on which Yahoo
reports no trading and repeats the last price (BDRY in 2018).

## Test

```
uv run ruff check src tests && uv run pytest -q
```
