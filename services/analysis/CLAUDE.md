# analysis — working notes for agents

The market analysis service: a point-in-time store (DuckDB catalog, one immutable DuckDB file per
run, a raw archive) behind signed HTTP. Its only caller is the markets Worker
(`workers/markets`); nothing else talks to it, and it never calls the Worker. Python 3.12,
uv-managed, FastAPI. Not an npm workspace.

## The contract

- Defined in `docs/developers/market-analysis-v1.md`. The Worker's zod mirror is
  `workers/markets/src/analysis/`. A contract change updates the service, that mirror and the doc
  in one commit.
- Requests are signed (`src/analysis/sign.py`, byte-identical to `packages/kernel/src/sign.ts`);
  every route but `/healthz` is rejected with 401 `bad_signature` otherwise. The signature covers
  the path without the query string.
- Errors are `{"code", "message", "permanent"}`: 401 `bad_signature`, 422 for permanent refusals,
  503 for transient ones.

## Rules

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
