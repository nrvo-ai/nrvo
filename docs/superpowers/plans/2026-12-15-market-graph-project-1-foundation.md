# Market graph, project 1: the foundation — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Python analysis service (`services/analysis`) with a point-in-time store and a signed contract, and a market Worker (`workers/markets`) whose desk object holds the user's authored data with undo, takes authored snapshots as of any sequence or date, starts analysis runs and serves bounded reads — with no analysis yet.

**Architecture:** The Worker is the only caller of the service (HMAC-signed HTTP, the `services/fetch` pattern). Authored data (exposures, labels, memberships, notes) lives in one desk object per team, recorded in the kernel's change log; a snapshot as of a change sequence is rebuilt from that log, so it is bitemporal for free. The service keeps a catalog DuckDB (entities, aliases, runs), one immutable DuckDB file per run, and a raw archive; every computed table declares `causal` or `windowed` and carries `data_through`, so `asOf` is enforced from day one.

**Tech Stack:** TypeScript on Workers (Hono via `@nrvo/host`, `@nrvo/kernel`, Drizzle on Durable Object SQLite, vitest Workers pool); Python 3.12 (uv, FastAPI, uvicorn, duckdb, pydantic, pytest, ruff).

**Spec:** `docs/superpowers/specs/2026-12-15-market-graph-design.md` (build order item 1, and the sections it names).

## Global Constraints

- Self-managed, free software only. Personal use, one user. Simulated portfolios only (nothing in this project trades).
- New behaviour is an op with its input schema; authorize inside the op (missing access answers `not_found`); MCP descriptions are agent documentation (units, id sources, side effects).
- An op's `run` awaits only `ctx.db`; external I/O goes in `prepare` or after commit (the outbox).
- The Worker calls the service, never the reverse; Workers never import each other; nothing new imports `kernel-pg` or `host-node`.
- Server TypeScript: erasable syntax only; relative imports end in `.ts`.
- Signing: hex HMAC-SHA256 over `${method}\n${path}\n${ts}\n${sha256hex(body)}`, headers `x-nrvo-ts` / `x-nrvo-sig`, 5-minute window (`SIGN_SKEW_MS = 300_000`). Test vector: secret `test-secret`, `POST`, `/runs`, ts `1700000000000`, body `{"a":1}` → `d145f6f58e676b7fafdd4e69fe44aac3302caf4a886a6b90fad9d412a62f63e3`.
- Every computed row carries `run_id` and `data_through` (a date); every computed table declares `kind: 'causal' | 'windowed'`.
- Valid-time dates are `YYYY-MM-DD`; known times are ISO 8601 UTC with milliseconds.
- Reference-entity ids are the service's own, permanent, never a ticker, never reused.
- Every read returns `runId`, `baseRunId` and `snapshotSeq` of what produced it.
- `/query` is never available with `mask` (replay windows).
- Contract changes update `services/analysis`, `workers/markets/src/analysis/` and `docs/developers/market-analysis-v1.md` in one commit.

## Review Focus

1. **An `asOf` in the middle of a week, or before any data:** a read returns nothing later than `asOf` and an empty result (not an error) when nothing qualifies — pinned in Task 4 (`test_as_of_before_any_data_is_empty`).
2. **Undo, then a snapshot as of the sequence before the undo:** the snapshot shows the state before the undo, and one after shows it reverted — pinned in Task 9 (`snapshot as of a sequence before an undo`).
3. **The service down or refusing the signature when an agent starts a run:** `runs.start` still commits (the run waits in the outbox as `queued`) and `runs.get` says why it hasn't started — pinned in Task 10 (`a run waits while the service is down`).
4. **An agent writing an exposure to a ticker instead of an entity id:** refused with `bad_request` naming the closest entities — pinned in Task 8 (`exposures.upsert refuses a ticker and suggests ids`).
5. **A label made its own ancestor through membership:** refused with `bad_request`, nothing written — pinned in Task 8 (`labels.addMember refuses a cycle`).

---

## File structure

```
packages/kernel/src/sign.ts                     signing (moved from documents), exported as @nrvo/kernel/sign
packages/documents/src/service/sign.ts          re-exports @nrvo/kernel/sign

services/analysis/                              Python service (not an npm workspace: no package.json)
  pyproject.toml, uv.lock, Dockerfile, CLAUDE.md, README.md
  src/analysis/
    config.py        Settings from env (ANALYSIS_SECRET, ANALYSIS_DATA_DIR, PORT, RUN_RETENTION, MASK_KEY)
    sign.py          verify_request / sign_request
    app.py           create_app(settings): FastAPI routes, signature middleware
    contract.py      pydantic models (AuthoredSnapshot, RunRequest, Run, ReadRequest, ReadResult, QueryRequest, ...)
    store/archive.py raw archive (immutable put/get)
    store/catalog.py catalog.duckdb: entities, entity_attrs, aliases, runs
    store/tables.py  TableSpec registry, as_of filter, run file layout
    runs.py          RunManager: start (serialized), execute (empty analysis), orphans, prune
    reads.py         named-read registry, caps, mask
    query.py         guarded ad-hoc SQL
    seed.py          `python -m analysis.seed <file.json>`: load entities for dev and tests
  tests/             pytest, one file per module above
  contract-fixtures/ JSON fixtures shared with the Worker's tests
.github/workflows/analysis.yml                  ruff + pytest
compose.market.yaml                             the service for local and open-compute use

workers/markets/                                the market Worker (no web app in this project)
  package.json, cloudflare.config.ts, drizzle.config.ts, tsconfig.json, vitest.config.ts,
  CLAUDE.md, README.md, ARCHITECTURE.md
  drizzle/account/, drizzle/desk/               generated migration sets
  src/
    index.ts           router Worker: createWorkerApp, scheduled() for nightly runs
    env.ts             Env, settings, hostConfig
    kernel.ts          op inputs, Register augmentation, change entities
    mcp.ts             configureMcp with the market instructions
    router.ts          routerEnv: account + desk objects (desk id = team id)
    scopes.ts          requireDesk
    objects/account.ts AccountObject (personal team on sign-up)
    objects/desk.ts    DeskObject (authored data, outbox delivery of run.start)
    objects/stubs.ts, objects/current.ts
    schema/account.ts, schema/desk.ts, schema/columns.ts
    analysis/contract.ts  zod mirror of the service contract
    analysis/client.ts    analysisService(env): signed client, test override
    snapshot.ts        authoredStateAt(db, at)
    ops/index.ts, ops/account.ts, ops/authored.ts, ops/graph.ts, ops/changes.ts, ops/runs.ts, ops/market.ts
    test/helpers.ts, test/setup.ts, test/env.d.ts
    *.test.ts
docs/developers/market-analysis-v1.md           the contract
```

---

### Task 1: Signing moves to the kernel

**Files:**

- Create: `packages/kernel/src/sign.ts`, `packages/kernel/test/sign.test.ts`
- Modify: `packages/kernel/package.json` (exports `"./sign": "./src/sign.ts"`), `packages/documents/src/service/sign.ts` (becomes `export * from '@nrvo/kernel/sign';`), `packages/kernel/CLAUDE.md` (one line: what `sign.ts` is)
- Delete: `packages/documents/src/service/sign.test.ts` (its cases move to the kernel test)

**Interfaces:**

- Produces: `signRequest(secret, method, path, body: Uint8Array, nowMs?) → Promise<{'x-nrvo-ts','x-nrvo-sig'}>`, `verifyRequest(secret, method, path, body, headers: Headers, nowMs?) → Promise<boolean>`, `SIGN_SKEW_MS`, `TS_HEADER`, `SIG_HEADER` — unchanged signatures, new home.

- [ ] **Step 1:** Move the existing tests to `packages/kernel/test/sign.test.ts` importing `../src/sign.ts`, and add `it('matches the cross-language vector')` asserting `signRequest('test-secret','POST','/runs', utf8('{"a":1}'), 1700000000000)` gives `x-nrvo-sig` `d145f6f5…62f63e3` (full value in Global Constraints).
- [ ] **Step 2:** `npm test -w @nrvo/kernel` → FAIL (module not found).
- [ ] **Step 3:** `git mv packages/documents/src/service/sign.ts packages/kernel/src/sign.ts`; fix its header comment (shared by every Worker and its signed services); add the export; recreate `packages/documents/src/service/sign.ts` as the re-export.
- [ ] **Step 4:** `npm test -w @nrvo/kernel && npm test -w @nrvo/documents && npm test -w @nrvo/fetch-service && npm test -w @nrvo/study-worker && npm run lint` → all PASS.
- [ ] **Step 5:** Commit `Kernel: request signing, shared by Workers and their services (moved from documents)`.

---

### Task 2: The analysis service skeleton, signed

**Files:**

- Create: `services/analysis/pyproject.toml`, `uv.lock`, `Dockerfile`, `CLAUDE.md`, `README.md`, `src/analysis/__init__.py`, `config.py`, `sign.py`, `app.py`, `tests/test_sign.py`, `tests/test_app.py`, `.github/workflows/analysis.yml`, `compose.market.yaml`, `docs/developers/market-analysis-v1.md` (skeleton: purpose, signing, `/healthz`, error shape; later tasks add their routes)

**Interfaces:**

- Produces: `Settings(secret: str, data_dir: Path, port: int = 8791, run_retention: int = 30, mask_key: str)` from env `ANALYSIS_SECRET` (required), `ANALYSIS_DATA_DIR` (default `/data`), `PORT`, `RUN_RETENTION`, `ANALYSIS_MASK_KEY` (required); `create_app(settings) -> FastAPI`; `verify_request(secret, method, path, body: bytes, headers: Mapping[str,str], now_ms: int | None = None) -> bool`; `sign_request(...) -> dict[str,str]`; error body `{"code": str, "message": str, "permanent": bool}` with 401 `bad_signature`, 422 for permanent refusals, 503 for transient.
- pyproject: `requires-python = ">=3.12,<3.13"`, deps `fastapi>=0.115`, `uvicorn[standard]>=0.30`, `pydantic>=2.7`, `duckdb>=1.1`; dev group `pytest>=8`, `ruff>=0.17`, `httpx>=0.27`.

- [ ] **Step 1:** Tests: `test_vector` (sign_request reproduces the Global Constraints vector); `test_verify_rejects_old_timestamp` (ts 301 s off → False); `test_verify_rejects_tampered_body`; `test_healthz_unsigned` (GET `/healthz` → 200 `{"ok": true}`); `test_unsigned_route_401` (POST `/runs` without headers → 401 with `code == "bad_signature"`).
- [ ] **Step 2:** `cd services/analysis && uv run pytest -q` → FAIL.
- [ ] **Step 3:** Implement `sign.py` (hmac + hashlib, `hmac.compare_digest`), `config.py`, `app.py` (a middleware verifying every route but `/healthz` over the raw body; `main` via `uvicorn analysis.app:main --factory`). Dockerfile: `python:3.12-slim`, uv, `CMD` runs uvicorn on `0.0.0.0:$PORT`. `compose.market.yaml`: service `analysis` built from `services/analysis`, env from `.env.market`, volume `marketdata:/data`, port `127.0.0.1:8791:8791`. CI workflow mirrors `stt.yml` (setup-uv, `uv sync --frozen`, ruff, pytest) on changes under `services/analysis/**`. `CLAUDE.md`: what it owns, the rules (Worker is the only caller; never log bodies or secrets; computed tables declare kind and `data_through`; raw archive is immutable), how to test.
- [ ] **Step 4:** `uv run ruff check src tests && uv run pytest -q` → PASS.
- [ ] **Step 5:** Commit `Analysis service: skeleton behind signed HTTP`.

---

### Task 3: Catalog and raw archive

**Files:**

- Create: `src/analysis/store/__init__.py`, `store/archive.py`, `store/catalog.py`, `src/analysis/seed.py`, `tests/test_archive.py`, `tests/test_catalog.py`, `contract-fixtures/entities.json`

**Interfaces:**

- Produces:
  - `Archive(root: Path)`: `put(source: str, day: date, name: str, data: bytes) -> Path` (refuses to overwrite: raises `ArchiveExists`), `get(source, day, name) -> bytes`, `days(source) -> list[date]`. Layout `raw/<source>/<YYYY-MM-DD>/<name>`.
  - `Catalog(path: Path)` over `catalog.duckdb` with tables `entities(id, kind ∈ asset|company|sector|driver|filing, created_at)`, `entity_attrs(entity_id, attr ∈ ticker|name|sic|exchange|listed|delisted|delist_reason, value, valid_from DATE, valid_to DATE NULL, known_at TIMESTAMP)`, `aliases(old_id, new_id, at)`, `runs(...)` (Task 5).
  - `Catalog.new_entity_id(kind) -> str` (`e_` + 16 base32 chars, random; never reused), `add_entity(kind, attrs) -> str`, `resolve(id) -> str | None` (follows aliases), `search(text: str, as_of: date | None, limit: int) -> list[EntityHit]` (`EntityHit(id, kind, ticker, name, score)`; matches ticker exactly first, then name prefix, then name contains), `attrs_as_of(id, as_of) -> dict[str,str]`.
  - `python -m analysis.seed <file>` loads `contract-fixtures/entities.json` shape `[{kind, attrs:[{attr,value,valid_from,valid_to?}]}]`.
  - `contract-fixtures/entities.json`: at least ZIM (asset, ticker `ZIM` from 2021-01-28), Walmart (`WMT`), a driver `Freight PPI`, a company that changed ticker (`FB` until 2022-06-08, then `META`), and a delisted company (Bed Bath & Beyond, `BBBY`, delisted 2023-05-03, `delist_reason` `performance`).
  - `Catalog.listed_as_of(day: date) -> list[str]`: entity ids listed on `day` (listed ≤ day and not delisted before it) — the base of every universe rule (project 2 adds the dollar-volume ranking).

- [ ] **Step 1:** Tests: `test_put_refuses_overwrite`; `test_ticker_change_as_of` (`attrs_as_of(meta, 2022-01-03)["ticker"] == "FB"`, on 2022-06-09 `"META"`); `test_search_ticker_first` (`search("WMT")[0].ticker == "WMT"`); `test_resolve_follows_alias` (alias old→new: `resolve(old) == new`; unknown → `None`); `test_ids_never_reused` (1,000 new ids are unique and none equals a deleted entity's id); `test_listed_as_of_keeps_later_delistings` (`listed_as_of(2022-06-01)` includes BBBY; `listed_as_of(2023-06-01)` does not).
- [ ] **Step 2:** `uv run pytest tests/test_archive.py tests/test_catalog.py -q` → FAIL.
- [ ] **Step 3:** Implement. One `duckdb.connect(path)` per `Catalog`, writes behind a `threading.Lock`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `Analysis service: catalog with dated attributes, aliases and the raw archive`.

---

### Task 4: Computed tables, run files and `asOf`

**Files:**

- Create: `src/analysis/store/tables.py`, `tests/test_tables.py`

**Interfaces:**

- Produces:
  - `TableSpec(name: str, kind: Literal['causal','windowed'], columns: dict[str,str], entity_columns: tuple[str,...] = ())` — every table also gets `run_id VARCHAR`, `data_through DATE`, and windowed tables `pit_date DATE` (the point-in-time snapshot date).
  - `REGISTRY: dict[str, TableSpec]` and `register(spec)` (duplicates raise).
  - `run_file(data_dir, run_id) -> Path` = `runs/<run_id>.duckdb`; a run writes its file then marks it read-only (`chmod 0o444`).
  - `as_of_clause(spec, as_of: date | None) -> tuple[str, list]`: causal → `data_through <= ?`; windowed → `pit_date = (SELECT max(pit_date) FROM t WHERE pit_date <= ?)` (and `data_through <= ?`); `None` → no filter.

- [ ] **Step 1:** Tests with two fake specs registered in the test (`fake_causal`, `fake_windowed`) and rows for several dates: `test_causal_as_of` (no row with `data_through` after `asOf`); `test_windowed_reads_latest_snapshot_before` (two `pit_date`s, `asOf` between them → rows of the earlier only); `test_as_of_before_any_data_is_empty` (empty list, no error); `test_every_table_has_run_id_and_data_through` (creating a table from any registered spec yields both columns).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; `create_tables(con, specs)` builds DDL from the specs.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `Analysis service: computed-table registry, run files and point-in-time filters`.

---

### Task 5: Runs

**Files:**

- Create: `src/analysis/contract.py`, `src/analysis/runs.py`, `tests/test_runs.py`, `contract-fixtures/snapshot.json`, `contract-fixtures/run-request.json`
- Modify: `app.py` (routes `POST /runs`, `GET /runs/{run_id}`), `store/catalog.py` (`runs` table), `docs/developers/market-analysis-v1.md`

**Interfaces:**

- Produces (pydantic, camelCase on the wire):
  - `AuthoredSnapshot { seq: int, at: str, exposures: [Exposure], labels: [Label], memberships: [Membership], referencedRunIds: [str] }`
    - `Exposure { id, fromId, toId, kind ∈ supplier|customer|input_cost|competitor|holding|route|other, effect ∈ positive|negative|unknown, strength: float 0..1, citationDate: str|None, knownAt: str }`
    - `Label { id, name, level: int ≥ 0, specialist: str, weighting: 'equal', knownAt }`
    - `Membership { labelId, memberKind ∈ asset|label, memberId, since: str|None, until: str|None, knownAt }`
  - `RunRequest { key: str, scope ∈ full|authored, baseRunId: str|None, snapshot: AuthoredSnapshot }`
  - `Run { runId, key, scope, baseRunId: str|None, snapshotSeq: int, status ∈ queued|running|done|failed, startedAt, finishedAt: str|None, error: str|None, orphans: [ {source: 'exposure'|'membership', id: str, entityId: str} ] }`
  - `RunManager(settings, catalog)`: `start(req) -> Run` (idempotent by `key`: the same key returns the existing run), runs execute one at a time on a background thread; `get(run_id) -> Run | None`; `prune(keep: int, referenced: set[str])` deletes run files and rows beyond the latest `keep` full runs (with their authored runs), never a referenced run or the base of a kept run.
  - Project 1's analysis is empty: a run creates its file with a `run_info` table (`run_id, scope, base_run_id, snapshot_seq, data_through`), computes orphans (snapshot entity ids that `Catalog.resolve` can't resolve), stores the snapshot in the run file, and finishes `done`. `authored` without `baseRunId` uses the latest `done` full run; with none, it fails with `no_base_run`.

- [ ] **Step 1:** Tests: `test_start_is_idempotent_by_key`; `test_runs_are_serialized` (two starts; the second's `startedAt` ≥ the first's `finishedAt`); `test_orphans_listed` (snapshot fixture with one unknown entity → one orphan, run `done`); `test_authored_needs_base` (no full run → `failed`, `error == "no_base_run"`); `test_prune_keeps_referenced` (5 full runs, keep 2, referenced = {oldest} → oldest, newest two remain); `test_run_file_read_only` (file mode has no write bit); `test_route_roundtrip` (signed POST `/runs` with `contract-fixtures/run-request.json` → 200, then GET → `status == "done"`).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; document `/runs` in the contract doc.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `Analysis service: runs (idempotent, serialized, per-run files, orphans, retention)`.

---

### Task 6: Reads, `/entities` and `mask`

**Files:**

- Create: `src/analysis/reads.py`, `tests/test_reads.py`, `contract-fixtures/read-request.json`
- Modify: `app.py` (`GET /entities`, `POST /read`), `contract.py`, the contract doc

**Interfaces:**

- Produces:
  - `ReadRequest { name: str, params: dict, asOf: str|None, mask: str|None, runId: str|None, limit: int = 200 (max 2000) }`; `ReadResult { runId, baseRunId, snapshotSeq, rows: [dict], truncated: bool }`.
  - `@named_read(name, tables: tuple[str,...], entity_columns: tuple[str,...])` registers `fn(ctx: ReadCtx, params) -> list[dict]` where `ReadCtx` holds a read-only connection with the run file attached as `run`, the catalog attached read-only as `cat`, and `as_of`.
  - Project 1's reads: `run.orphans` (the run's orphans) and `entity.attrs` (`params.ids`, attributes as of `asOf`).
  - `mask_id(mask_key, window_id, entity_id) -> str` = `"x_" + hex(hmac_sha256(mask_key, f"{window_id}|{entity_id}"))[:12]`; with `mask`, every value in a read's `entity_columns` is replaced by its mask id and attributes `ticker` and `name` are dropped.
  - Caps: `limit` rows and 256 KiB of JSON; over either → rows cut, `truncated: true`.
  - `GET /entities?q=&asOf=&limit=` → `[EntityHit]`.
  - Unknown read → 422 `unknown_read` (permanent); unknown `runId` → 422 `unknown_run`.

- [ ] **Step 1:** Tests: `test_read_names_its_run` (result carries `runId`, `baseRunId`, `snapshotSeq` of the latest done run); `test_entity_attrs_as_of` (META's ticker on 2022-01-03 is `FB`); `test_mask_hides_ids_and_names` (with `mask="w1"`, no row contains a real entity id, `ticker` or `name`, and the same entity masks the same way twice in `w1` and differently in `w2`); `test_caps_truncate`; `test_unknown_read_422`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `Analysis service: named reads with asOf, mask and caps; entity search`.

---

### Task 7: Guarded `/query`

**Files:**

- Create: `src/analysis/query.py`, `tests/test_query.py`
- Modify: `app.py` (`POST /query`), `contract.py`, the contract doc

**Interfaces:**

- Produces: `QueryRequest { sql: str, runId: str|None, mask: str|None, limit: int = 500 (max 2000), timeoutMs: int = 15000 (max 30000) }`; `QueryResult { runId, baseRunId, snapshotSeq, columns: [str], rows: [list], truncated: bool }`. `mask` present → 422 `query_not_in_replay` (permanent). Runs on a fresh in-memory connection that attaches the run file and the catalog `READ_ONLY`, then `SET enable_external_access = false; SET lock_configuration = true;` before the user's SQL; exactly one statement; a `threading.Timer` calls `con.interrupt()` at the timeout → 422 `query_timeout` (not permanent); 256 KiB output cap.

- [ ] **Step 1:** Tests: `test_select_works`; `test_refuses_write` (`CREATE TABLE …` / `INSERT` → 422); `test_refuses_external_access` (`SELECT * FROM read_csv('/etc/passwd')` → 422); `test_refuses_set_and_attach` (`SET threads = 1`, `ATTACH 'x.db'`, `INSTALL httpfs` → 422); `test_refuses_two_statements`; `test_timeout_interrupts` (a cross join over `range(1e9)` with `timeoutMs=200` → `query_timeout` within 2 s); `test_refused_with_mask`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `Analysis service: guarded read-only SQL`.

---

### Task 8: The market Worker, its desk and authored data

**Files:**

- Create: everything under `workers/markets/` listed in the file structure except `snapshot.ts`, `ops/runs.ts`, `ops/market.ts` (Tasks 9–11); `drizzle/account`, `drizzle/desk` (generated: `npm run db:generate -w @nrvo/markets-worker`); tests `src/authored.test.ts`, `src/analysis/client.test.ts`, `src/catalog.test.ts` (op catalog snapshot, as Study's)
- Modify: `biome.json` (workers/markets in the Workers import rules, as workers/study)

Follow `workers/study` for every piece of wiring (config, env, router, account object with a personal team on sign-up, `current.ts` — `prepare` reaches the Worker env through `currentObject().env` — stubs, test helpers, vitest pool config, MCP). Differences:

**Interfaces:**

- Consumes: `signRequest` (Task 1); the service contract (Tasks 5–7, `contract-fixtures/`).
- Produces:
  - `analysis/contract.ts`: zod schemas mirroring `contract.py` (`AuthoredSnapshot`, `RunRequest`, `Run`, `ReadRequest`, `ReadResult`, `QueryRequest`, `QueryResult`, `EntityHit`, `ServiceError`) and their types.
  - `analysis/client.ts`: `analysisService(env) → AnalysisService { entities(q, asOf?, limit?), startRun(req), getRun(runId), read(req), query(req), schema() }`; `setAnalysisServiceForTests(f | null)` (reset in `test/setup.ts`). Signed requests to `ANALYSIS_URL` (default `http://127.0.0.1:8791`) with `ANALYSIS_SECRET`; a 422 with `permanent: true` → `AnalysisServiceError(permanent: true)`; network errors and 5xx → `AnalysisServiceError(permanent: false)`; a 401 → permanent, message "The analysis service refused this server's signature (ANALYSIS_SECRET differs)."
  - Desk ref `{ kind: 'desk', id: teamId }`, object name `desk:<teamId>`; `routerEnv.teamOf(home)` returns `home.id` for `desk` (the router reads the caller's role in that team).
  - `requireDesk(ctx, deskId, need: AccessLevel)` in `scopes.ts` (role → access as Study's `accessOf`; `not_found` "Desk" otherwise).
  - Tables in `schema/desk.ts` (ids `newScopedId(prefix, deskRef)`; `createdAt`/`updatedAt` via `now`):
    - `exposures(id 'exp', from_id, to_id, kind, effect, strength real, citation_date text null, citations json [{accession, section, quote} | {anchor}], note text)`
    - `labels(id 'lbl', name, description, level int, specialist, weighting 'equal', evidence json [{kind: 'exposure'|'anchor'|'filing'|'run', ref: string, runId?: string}])`
    - `memberships(id 'mem', label_id, member_kind 'asset'|'label', member_id, since text null, until text null)` unique (label_id, member_kind, member_id)
    - `notes(id 'note', kind 'note'|'writeup', title, body, refs json)`
  - Change entities `exposure`, `label`, `membership`, `note`, each `registerChangeEntity` with its table (generic restore).
  - Ops (home: the desk from `deskId`; surfaces `['web','mcp']` unless said):
    - `desks.list` (account home) → `[{ deskId, name }]` for the caller's teams.
    - `exposures.upsert { deskId, id?, fromId, toId, kind, effect, strength, citationDate?, citations, note? }` → `Exposure`. `prepare` checks `fromId`/`toId` with the service (`analysisService(currentObject().env).entities`): an id the service doesn't know → `bad_request` "Unknown entity id <id>; did you mean <id> (<ticker>, <name>)…" listing up to 3 hits of `entities(q=<id>)`.
    - `exposures.delete { deskId, id }`.
    - `labels.upsert { deskId, id?, name, description, level, specialist, evidence }`, `labels.delete { deskId, id }` (refused with `conflict` while it has members or is a member).
    - `labels.addMember { deskId, labelId, memberKind, memberId, since? }`: `label` members must exist in the desk and have a lower level, and adding must not create a cycle (`bad_request`); `asset` members are checked with the service like exposure endpoints.
    - `labels.endMember { deskId, membershipId, until }` (sets `until`; `until` ≥ `since`).
    - `labels.removeMember { deskId, membershipId }` (deletes; the description says: for mistakes — use endMember when it stopped belonging).
    - `notes.upsert { deskId, id?, kind, title, body, refs }`, `notes.delete { deskId, id }`.
    - `changes.list` / `changes.revert` / `changes.revertGroup` for the desk, following Study's `ops/changes.ts`.
    - `graph.neighbors { deskId, entityId, depth ≤ 3 (default 1), limit ≤ 200 }` → exposures reachable from or to `entityId` within `depth` hops (recursive CTE over `exposures`), with each edge's depth.
  - Each write records its change with before/after snapshots; summaries name the thing ("Exposure ZIM → WMT (input_cost)").
- MCP instructions (`mcp.ts`): what the desk is (authored data, undoable), where ids come from (`market_entities` for entity ids, `desks_list` for the desk), that entity ids are never tickers, and that every change shows in `changes_list` and can be undone. Written for an LLM, as Study's.

- [ ] **Step 1:** Tests in `src/authored.test.ts` (stub `analysisService` with `contract-fixtures/entities.json` ids): `exposures.upsert writes and changes.revert undoes it`; `exposures.upsert refuses a ticker and suggests ids` (fromId `"ZIM"` → `bad_request` whose message contains the ZIM entity id); `labels.addMember refuses a cycle` (A ⊃ B, then B ⊃ A → `bad_request`, no row written); `labels.addMember refuses a child label of the same or higher level`; `labels.endMember keeps the row and sets until`; `labels.removeMember deletes`; `a member of another team gets not_found`; `graph.neighbors respects depth` (A→B→C→D, depth 2 from A returns A→B and B→C only). `src/analysis/client.test.ts` (a fake `fetch`): `contract fixtures parse` (each `services/analysis/contract-fixtures/*.json` parses with its zod schema); `requests are signed` (the fake verifies with `verifyRequest`); `the signature mismatch message names ANALYSIS_SECRET`; `5xx is transient, 422 permanent follows the body`. `src/catalog.test.ts`: the op catalog snapshot (names, surfaces, input JSON Schemas).
- [ ] **Step 2:** `npm test -w @nrvo/markets-worker` → FAIL.
- [ ] **Step 3:** Implement; generate migrations; write `workers/markets/CLAUDE.md` (layout, rules from Global Constraints that touch the Worker, how to test), `README.md` (settings and secrets: `MARKETS_PUBLIC_URL`, `ANALYSIS_URL`, `ANALYSIS_SECRET`, Google sign-in as Study), `ARCHITECTURE.md` (objects, ops, how runs and snapshots work, pointing at the spec).
- [ ] **Step 4:** `npm test -w @nrvo/markets-worker && npm run typecheck -w @nrvo/markets-worker && npm run lint` → PASS.
- [ ] **Step 5:** Commit `Markets: the Worker, its desk object and authored data with undo`.

---

### Task 9: Snapshots as of a sequence or a date

**Files:**

- Create: `workers/markets/src/snapshot.ts`, `src/snapshot.test.ts`

**Interfaces:**

- Consumes: the desk tables and change entities of Task 8; the kernel's `changes` table.
- Produces:
  - `currentSeq(db) → Promise<number>`: the desk's latest change `rowid` (0 when none). The **sequence** of a snapshot is this rowid: it follows commit order within the object.
  - `seqAt(db, at: Date) → Promise<number>`: the latest `rowid` with `changes.at ≤ at`.
  - `authoredStateAt(db, seq: number) → Promise<AuthoredSnapshot>` (the Task 5 shape; the type from `analysis/contract.ts`, Task 8): for each (entity, entityId) among `exposure`, `label`, `membership`, take the `after` of its latest change with `rowid ≤ seq` (none or a delete → absent); `knownAt` = that change's `at`; `referencedRunIds` = run ids in labels' `evidence` and notes' `refs` as of `seq`. `at` = the time of change `seq`.
  - The state at `currentSeq` must equal the live tables (a test checks it, so a write that skips `ctx.record` is caught).

- [ ] **Step 1:** Tests: `snapshot at the current sequence equals the live tables` (after a mix of writes, undos and deletes); `snapshot as of a sequence before an undo` (write, note seq s1, undo; `authoredStateAt(s1)` has the exposure, at current seq it's gone); `seqAt picks the last change at or before a time`; `a membership ended later still shows since/until as of then` (end at s2; snapshot at s1 has `until: null`, at s2 has the date); `referencedRunIds collects runs from evidence and notes`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement with one query per entity kind (window function over `changes` partitioned by `entity_id`, `rowid ≤ ?`).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `Markets: authored snapshots as of a sequence or a date, from the change log`.

---

### Task 10: Runs

**Files:**

- Create: `workers/markets/src/ops/runs.ts`, `src/runs.test.ts`
- Modify: `src/objects/desk.ts` (`deliver('run.start')`), `src/objects/account.ts` (`desks()` index), `src/schema/desk.ts` (`runs` table), `src/index.ts` (`scheduled`), `cloudflare.config.ts` (`triggers.scheduled({ schedule: '30 22 * * 1-5' })` — 22:30 UTC on weekdays, after the US close), `src/kernel.ts`

**Interfaces:**

- Consumes: `analysisService` (Task 8); `authoredStateAt`, `currentSeq` (Task 9).
- Produces:
  - Desk table `runs(id 'run' scoped, scope, snapshot_seq, service_run_id null, status 'queued'|'started'|'failed', error null, requested_by, created_at)`.
  - Ops: `runs.start { deskId, scope: 'full'|'authored' }` (surfaces web, mcp, internal): inserts a `runs` row with `snapshot_seq = currentSeq`, enqueues outbox `run.start { runRowId }`, returns the row. `runs.list { deskId, limit }`, `runs.get { deskId, id }` → the row plus the service's `Run` when started (fetched in `prepare`).
  - `DeskObject.deliver('run.start', { runRowId })`: builds `authoredStateAt(db, row.snapshot_seq)`, calls `startRun({ key: runRowId, scope, snapshot })` (idempotent by key), stores `service_run_id` and `status 'started'`; a permanent error stores `status 'failed'` and `error` and does not throw (the outbox moves on); a transient error throws (retried).
  - `scheduled(event, env)`: for every team with a desk (an `AccountObject.desks()` RPC: teams whose desk received an op — the desk reports itself once via outbox `desk.indexed`, as Study's space does), `runSystemOp('runs.start', { deskId, scope: 'full' }, 'nightly')`.

- [ ] **Step 1:** Tests: `runs.start sends the snapshot as of its sequence` (stub service records the request: `snapshot.seq === row.snapshot_seq`; writes after the start don't appear); `a run waits while the service is down` (stub throws transient: row stays `queued`, `runs.get` shows `queued`; stub recovers → after the outbox retry the row is `started`); `a refused run is failed, not retried` (permanent error → `failed` with the message); `scheduled starts a full run per desk`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; regenerate the desk migrations.
- [ ] **Step 4:** `npm test -w @nrvo/markets-worker && npm run typecheck -w @nrvo/markets-worker` → PASS.
- [ ] **Step 5:** Commit `Markets: the analysis client, runs through the outbox, nightly full runs`.

---

### Task 11: Reads for agents and the dashboard

**Files:**

- Create: `workers/markets/src/ops/market.ts`, `src/market.test.ts`
- Modify: `src/mcp.ts` (instructions name the read tools), `services/analysis` contract doc (the table catalog section `market.query` describes), root `README.md`, `ARCHITECTURE.md`, `CLAUDE.md` (the new Worker and service in their lists)

**Interfaces:**

- Consumes: `analysisService` (Task 8).
- Produces ops (read; surfaces web, mcp; authorization `requireDesk(…, 'read')`; the service call in `prepare`):
  - `market.entities { deskId, q, asOf?, limit ≤ 50 }` → `EntityHit[]`. Description: the source of every entity id; tickers are attributes, ids are permanent.
  - `market.read { deskId, name, params, asOf?, runId?, limit? }` → `ReadResult`. Description lists the named reads (`run.orphans`, `entity.attrs`) with their params, and says results name the run and snapshot that produced them and that `asOf` returns only what was known by that date.
  - `market.query { deskId, sql, runId?, limit?, timeoutMs? }` → `QueryResult`. Description: read-only SQL over the run (`run.*`) and catalog (`cat.*`) tables, the table list generated from `GET /schema` (add the route: table names, kinds, columns), limits and timeout; prefer `market_read`.
  - No op passes `mask` in this project (replay windows arrive with project 5a).

- [ ] **Step 1:** Tests (stub service): `market.read forwards asOf and returns run provenance`; `market.query refuses for a non-member with not_found`; `market.entities caps limit at 50`; `service errors map to op errors` (permanent → `bad_request` with the service message; transient → `unavailable`).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; add `GET /schema` to the service with a test (`test_schema_lists_registered_tables`).
- [ ] **Step 4:** `npm test -w @nrvo/markets-worker && npm run typecheck && npm run lint && (cd services/analysis && uv run ruff check src tests && uv run pytest -q)` → PASS.
- [ ] **Step 5:** Commit `Markets: entity search, named reads and guarded SQL for agents`.

---

### Task 12: End-to-end against the real service

**Files:**

- Create: `workers/markets/scripts/e2e.ts` (run by `npm run e2e -w @nrvo/markets-worker`), `services/analysis/tests/test_e2e_contract.py`

**Interfaces:**

- Consumes: everything above.

- [ ] **Step 1:** `test_e2e_contract.py`: start the app with a temp data dir and the seed fixture; send the TS-generated request fixtures (`contract-fixtures/*.json`) signed; assert each response parses with the pydantic models and matches the fixture's expected shape.
- [ ] **Step 2:** `e2e.ts`: with `compose.market.yaml` up and `cf dev` running against it (README steps), sign up through the dev login, `desks.list`, write two exposures and a label with members, `runs.start full`, poll `runs.get` until `started` and the service run `done`, `market.read run.orphans` → empty, undo the label, `runs.start authored`, check the new run's `snapshotSeq` is higher. Prints `ok`/`FAIL` lines like `apps/autologger/server/scripts/mcp-smoke.ts`.
- [ ] **Step 3:** Run both; fix what they find.
- [ ] **Step 4:** `uv run pytest -q` and `npm run e2e -w @nrvo/markets-worker` → all `ok`.
- [ ] **Step 5:** Commit `Markets: end-to-end checks against the analysis service`.

---

## Not in this project (from the spec's build order)

Ingest and analysis (2), the backtest harness and live baselines (5a), agent tools and the specialist team (3), the dashboard and a web app for the Worker (4), the agent loop (5b). Until the web app exists, the Worker is used through its tests, the e2e script and MCP with a personal access token minted by the dev login.
