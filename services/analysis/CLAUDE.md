# analysis — working notes for agents

The market analysis service: a point-in-time store (DuckDB catalog, one immutable DuckDB file per
run, a raw archive) behind signed HTTP. Its only caller is the markets Worker
(`workers/markets`); nothing else talks to it, and it never calls the Worker. Python 3.12,
uv-managed, FastAPI. Not an npm workspace.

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
- No migrations yet: a catalog made before a change to the `runs` table is refused at start (start
  on an empty data directory). Add a migration once a deployment holds data.

- `GET /schema` is built from the DDL (`src/analysis/schema.py`). The Worker commits its answer as
  `workers/markets/src/analysis/schema.json`; after a table change regenerate it with `uv run python -m
  analysis.schema > ../../workers/markets/src/analysis/schema.json` (a test fails when it is stale).
- The Worker is the only caller. Never log request bodies or secrets.
- Every computed table declares `kind` (`causal` or `windowed`) and carries `run_id` and
  `data_through`.
- The raw archive is immutable: put once, never overwrite or delete.
- Reference-entity ids are the service's own, permanent, never a ticker, never reused.

## Tests

`cd services/analysis && uv run pytest -q` and `uv run ruff check src tests`. Tests build the app
with `create_app(Settings(...))`; no network, no env. CI: `.github/workflows/analysis.yml`.
