# analysis

Market analysis service for the markets Worker: signed HTTP over a DuckDB point-in-time store.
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
| `RUN_RETENTION`     | `30`     | runs kept before pruning                                         |

## Test

```
uv run ruff check src tests && uv run pytest -q
```
