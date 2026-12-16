# analysis — working notes for agents

The market analysis service: it downloads market data from public sources and serves it point-in-time
(a raw archive, a DuckDB catalog, a market store, one immutable DuckDB file per run) behind signed HTTP.
Its callers are the markets Worker (`workers/markets`) and the operator's CLI on the same host
(`python -m analysis.ingest`); it never calls the Worker. Python 3.12, uv-managed, FastAPI. Not an npm
workspace.

## Layout (`src/analysis/`)

```
app.py, config.py, contract.py, sign.py   the HTTP routes, settings, wire models, signatures
runs.py                                   runs: one at a time, their own thread; runs that wait for an ingest
reads.py, reads_*.py, query.py            named reads (market, company), ad-hoc SQL, over one run's view
sic.py                                    SIC code -> division, major group, industry group
joins.py                                  whose days are whose in the history of a joined asset
series.py                                 SQL for adjusted daily, weekly and monthly bars as of a day
schema.py, seed.py, stooq.py              GET /schema; fixture entities; the Stooq cross-check commands
ingest/  fetch.py                         the only code that reaches a source: throttle, backoff, refusals
         nasdaq.py, yahoo.py, gscpi.py, sec.py  one adapter per source: URLs, archive items, parsing
         load.py, outcome.py              archive items -> catalog and market store; identity rules; rebuild
         companies.py, companies_job.py   the SEC's facts and links -> catalog; what to ask it and when to stop
         proposals.py                     which two assets may be one: proposals for the operator, never joins
         manager.py, __main__.py          ingest jobs (their own thread); the operator's CLI
store/   archive.py                       the raw archive: bytes, then a commit record with the item's seq
         catalog.py, migrations.py        entities, dated attributes, bookkeeping; the catalog's versions
         decisions.py                     what the operator decided about two ids, and the list of them
         market.py, tables.py             sealed market generations; computed tables and run files
```

## The contract

- Defined in `docs/developers/market-analysis-v1.md`. The Worker's zod mirror is
  `workers/markets/src/analysis/`. A contract change updates the service, that mirror, the doc and
  `contract-fixtures/` in one commit.
- Requests are signed (`src/analysis/sign.py`, byte-identical to `packages/kernel/src/sign.ts`);
  every route but `/healthz` is rejected with 401 `bad_signature` otherwise. The signature covers
  the path without the query string.
- Errors are `{"code", "message", "permanent"}`. `permanent` in the body is the rule, not the
  status: 422 refusals can be transient (`no_run`, `query_timeout`) and a 500 can be permanent
  (`mask_leak`). 401 is `bad_signature`.

## Rules

- Every run has an `owner` (the desk). The latest run, the base of an authored run and retention
  are per owner, and another owner's run id answers `unknown_run` as if it never existed. Never
  look a run up for a read without its owner (`RunManager.get(run_id, owner)`, `latest_done(owner)`).
- Masked reads fail closed (`hindsight`) without `asOf` or when the run's `snapshotAt` is after it.
- **The catalog's schema is `store/migrations.py`.** A change is a new migration at the end of the list
  (never edit one that has shipped), with a test that upgrades real rows. It may not touch `raw/`.
- **Known time.** Every fact says when it was public and on what basis (`published`, `observed`,
  `backfilled`). `visible_attrs_sql` and the market reads' one helper apply the rule: never filter by hand, never
  invent a publication date (no date means `backfilled`, which masked reads leave out), and add a new read to
  the point-in-time test. Facts and bars are only ever added: a correction is a new row known on the day it
  was downloaded.
- **Archive first.** A source's answer is archived unmodified, then loaded from the archive, never
  straight from the network. A load decides only from the item and what earlier items gave; anything else
  it needs is decided at fetch time and kept in the item's `meta`. So a rebuild gives the same rows and ids.
- **Be a polite client.** All downloads go through `ingest/fetch.py`: one at a time, spaced, a generic
  User-Agent, no personal details. The one exception is `SEC_CONTACT`, which the SEC requires: the fetcher adds it, as it
  adds `FRED_API_KEY`, when it sends, only to that source's hosts (redirects included) and only over https. Neither may reach the
  archive, its metadata, an error, a log or a test; without its setting a source is `unconfigured` and sends nothing. A refusal (401, 403, 451, 999, repeated 429) stops the source; never
  work round it, not even by asking for another address of it in the same ingest. Yahoo's endpoint is unofficial and may go away: it is one adapter behind `bars`.
- **Identity.** When the files do not prove that two listings are one company, they are two entities (an
  alias can join them later). An alias counts from the UTC day of its `known_at` until that of its undoing: for any other day
  every answer is the one without it. `live_ids_sql` in `store/catalog.py` is the one rule for which aliases count and where
  a chain ends, and `_want` and `_known` in `reads_market.py` give a joined asset its one history (`joins.py`): never read
  `aliases` in another way, and take bars and actions of a new read through those two. A new name on the same symbol is a rename only when it
  keeps most of the old one's words. A symbol that passed to another asset brings the old one's bars with it at the
  source: `handovers` is decided at fetch time and archived, and only bars that continue the asset's own stored ones
  are loaded from before. That they differ from the former holder's proves nothing. Absence from a file is not a reason for a delisting.
  Bars are fetched only with the listings of the last session at hand, and never loaded past that day.
- **Nothing is joined automatically.** `propose` in `ingest/proposals.py` only writes `join_proposals` down, and any doubt makes a pair `unsure`; its
  reason names them all. Only the operator's command (`store/decisions.py`) writes `aliases`, and only adds to it: a decision is not ingested data, so no
  load may read or write that table, and a rebuild leaves it alone. The closes a proposal rests on are archived with the list of tickers.
  `confirm` refuses a join that would hide real prices; the caller gives it the days of the bars (`MarketStore.bar_days`), the catalog has none.
- **What cannot be settled is marked, not deleted:** an action missing from one answer is in doubt (`action_doubts`)
  until a later one settles it, whatever else that answer lists; bars from before an asset's listing stay and say so (`beforeListing`).
- **A read must not tell what came later,** nor that a fact valid on `asOf` ended afterwards (`validTo`). Of a later split: the source's old values are adjusted and rounded. `ingest/yahoo.py` gives them
  by one rule whatever came later, and volumes leave the store only rounded (`_LOTS`); what is lost at the source cannot be
  hidden (the contract says how much). A new read takes bars through the SQL in `store/market.py`.
- **One bad item never stops the others.** Whatever parsing it raises fails that item; only running out of memory or an
  unreadable disk stops the load, which then goes on later.
- **Foreign SQL gets a file without later rows** (`MarketStore.exact`) and an allowlist of tables (`query.py`), never a blocklist.
- **The market store is written as a copy:** DuckDB will not open a file for writing while this process
  has it attached, so never open a generation for writing. A run keeps `market_seq`; reads stop there.
  Raise `VERSION` in `store/market.py` with a change of its tables, or of what the loader makes of the same archive:
  the store is then built again from `raw/`.
- `GET /schema` is built from the DDL (`src/analysis/schema.py`). The Worker commits its answer as
  `workers/markets/src/analysis/schema.json`; after a table change regenerate it with `uv run python -m
  analysis.schema > ../../workers/markets/src/analysis/schema.json` (a test fails when it is stale).
- Never log request bodies or secrets.
- Every computed table declares `kind` (`causal` or `windowed`) and carries `run_id` and
  `data_through`.
- The raw archive (`raw/`) is immutable: put once, never overwrite or delete. It is the source data and the
  one folder to back up with the catalog; `market/` can always be rebuilt from it.
- Stooq's files are the owner's, for personal use: an archived cross-check, never a source of bars. No extract
  of them goes into the repo, a fixture, a log or a PR.
- Reference-entity ids are the service's own, permanent, never a ticker, never reused.

## Tests

`cd services/analysis && uv run pytest -q` and `uv run ruff check src tests`. Tests build the app
with `create_app(Settings(...))`, which has no network: fake sources go in as a `transport`
(`tests/fake_sources.py`), archive items come from `tests/market_items.py`. No env. CI: `.github/workflows/analysis.yml`.
