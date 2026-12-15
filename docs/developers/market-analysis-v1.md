# Market analysis contract v1

The contract between the markets Worker (`workers/markets/src/analysis/`) and the analysis service
(`services/analysis`). The Worker is the only caller; the service never calls the Worker. A change
updates the service, the Worker's mirror and this document in one commit. This version covers
signing, `/healthz`, the error shape, `/runs`, `/read` and `/entities`; later versions add queries.

## Signing

Every route but `/healthz` is signed with a shared secret (`ANALYSIS_SECRET`). The headers are
`x-nrvo-ts` (milliseconds since the epoch, decimal) and `x-nrvo-sig`: the hex HMAC-SHA256 of

```
${method}\n${path}\n${ts}\n${sha256hex(body)}
```

`path` is the URL path without the query string, exactly as sent: the service signs what it
receives, with no normalization. Ids that go in a path (run ids) are `[a-z0-9_]`, so a path never
needs percent-encoding. An empty body hashes the empty string. A
timestamp more than 300 s from the service's clock is refused. The TypeScript side is
`packages/kernel/src/sign.ts`, the Python side `services/analysis/src/analysis/sign.py`. Test
vector: secret `test-secret`, `POST`, `/runs`, ts `1700000000000`, body `{"a":1}` gives
`d145f6f58e676b7fafdd4e69fe44aac3302caf4a886a6b90fad9d412a62f63e3`.

## GET /healthz

Unsigned. `200 {"ok": true}`.

## Runs

Wire JSON is camelCase. Dates are `YYYY-MM-DD` (a real date); times are ISO 8601 UTC with
milliseconds and a literal `Z` (`2026-12-15T22:30:00.000Z`; no offsets, no naive times). Entity ids, run
ids and the `key` match `[a-z0-9_]+`. **Authored ids** — the ids of a desk's exposures, labels and
memberships, made by the Worker — have the shape `<prefix>_desk.team_<14>.<14>` (regex
`^[a-z]+_desk\.team_[0-9a-hjkmnp-tv-z]{14}\.[0-9a-hjkmnp-tv-z]{14}$`: lowercase Crockford base32,
no `i`, `l`, `o` or `u`); they never appear in a path. Anything else answers `422 invalid_request`. Fixtures: `services/analysis/contract-fixtures/snapshot.json` and
`run-request.json`.

### POST /runs

Body `RunRequest`:

```
{ key: string, scope: "full" | "authored", baseRunId: string | null, snapshot: AuthoredSnapshot }
AuthoredSnapshot { seq: int, at: string (ISO time), exposures: [Exposure], labels: [Label],
                   memberships: [Membership], referencedRunIds: [string] }
Exposure   { id (authored), fromId, toId, kind: supplier|customer|input_cost|competitor|holding|route|other,
             effect: positive|negative|unknown, strength: number 0..1, citationDate: string|null, knownAt }
Label      { id (authored), name, level: int >= 0, specialist: string, weighting: "equal", knownAt }
Membership { id (authored), labelId (authored), memberKind: asset|label,
             memberId (an entity id for asset, a label's authored id for label),
             since: string|null, until: string|null, knownAt }
```

Answers `200` with a `Run` at once; the run executes later, one at a time, on the service:

```
Run { runId, key, scope, baseRunId: string|null, snapshotSeq: int,
      status: queued|running|done|failed, startedAt, finishedAt: string|null, error: string|null,
      orphans: [ { source: "exposure"|"membership", id (authored), entityId } ] }
```

- **Idempotent by `key`:** a second `POST` with a key the service already knows returns that run
  unchanged and starts nothing, whatever else the body says.
- **Statuses:** `queued` (accepted, waiting), `running`, `done`, `failed` (`error` says why). A
  run left `queued` or `running` by a restart becomes `failed` with `error: "interrupted"`.
  `startedAt` is when the run was accepted, replaced by when execution began.
- **Scope:** `full` recomputes everything. `authored` builds on a base run: `baseRunId` if given,
  else the latest `done` full run. The base used is returned as `baseRunId`. Failures:
  `no_base_run` (none exists), `unknown_base_run` (`baseRunId` is not a `done` run).
- **Orphans:** entity ids in the snapshot that the catalog cannot resolve (aliases are followed).
  `exposure` orphans carry the exposure `id` and the missing `fromId` or `toId` as `entityId`;
  `membership` orphans (asset members only) carry the membership's own `id` and the `memberId` as
  `entityId`. Orphans do not fail a run.
- **Retention:** after each `done` full run the service keeps the latest `RUN_RETENTION` full
  runs, the authored runs built on them and every run named in `referencedRunIds` of a kept
  snapshot; older runs are deleted and answer `unknown_run`.
- A run leaves two read-only files, `runs/<runId>.duckdb` and `runs/<runId>.cat.duckdb` (the
  catalog as it was when the run executed), so a read reproduces from its run.

### GET /runs/{runId}

`200` with the `Run`; `404 unknown_run` when the id was never issued or has been pruned.

## Reads

### POST /read

Body `ReadRequest`; answers `200 ReadResult`. Fixture: `services/analysis/contract-fixtures/read-request.json`.

```
ReadRequest { name: string, params: object (default {}), asOf: string|null (YYYY-MM-DD),
              mask: string|null ([a-z0-9_]+, the replay window id), runId: string|null,
              limit: int (default 200, 1..2000) }
ReadResult  { runId, baseRunId: string|null, snapshotSeq: int, rows: [object], truncated: boolean }
```

- **Which run:** with `runId`, that run, which must be `done` (else `422 unknown_run`, also when its
  files have been pruned). Without it, the `done` run of any scope that finished last. With no `done`
  run at all: `422 no_run`, `permanent: false` (retry after a run finishes). `runId`, `baseRunId` and
  `snapshotSeq` in the result name the run that produced the rows.
- **`asOf`:** a day. Rows of computed tables are those usable on that day (`causal`: `data_through <=
  asOf`; `windowed`: the latest snapshot at or before `asOf` already known by then); an `asOf` before any
  data gives no rows, not an error. Attributes are those valid on that day; without `asOf` reads are
  unfiltered, and attributes are those valid today. Entity attributes come from the catalog frozen
  when the run executed, never the live one.
- **Reads (project 1):**
  - `run.orphans`: rows `{source, id, entityId}`, the run's orphans.
  - `entity.attrs`: `params.ids` (`[string]`, required); rows `{entityId, attr, value}`, the attributes
    valid on `asOf` (`ticker`, `name`, `sic`, `exchange`, `listed`, `delisted`, `delist_reason`).
    Unknown ids give no rows.
- **Caps:** at most `limit` rows and 256 KiB of compact JSON; rows are cut from the end and
  `truncated` is `true`. A `limit` above 2000 or below 1 is `422 invalid_request`. Rows are JSON-safe
  (dates are `YYYY-MM-DD` strings).
- **`mask`** (replay windows): every value in a read's entity columns (`entityId` above) is replaced by
  `"x_" + hex(hmac_sha256(MASK_KEY, windowId + "|" + entityId))[:12]`, the same entity giving the same
  value in one window and a different one in another; `entity.attrs` returns only an allowlist of attributes (today `sic`); `ticker`, `name`, `exchange`,
  `listed`, `delisted` and `delist_reason` are dropped, and a new attribute is hidden until it is added.
  `run.orphans` masks the orphan `id` as well as `entityId`. As a last guard, a masked result containing
  anything shaped like a real entity id is refused with `500 mask_leak` (`permanent: true`).
  Request `params` still carry **real** ids (they are matched before masking), so a replaying caller
  sends real ids and receives masked ones. `/query` is never available with `mask`.
- **Errors:** `422 unknown_read` (permanent; the message lists the known names), `422 unknown_run`,
  `422 no_run` (not permanent), `422 invalid_request` (bad body, or `params` that do not fit the read),
  `503 read_failed` (`permanent: false`; the run's files exist but could not be opened).

### GET /entities

Two forms, exactly one of `q` and `ids` (both, or neither, is `422 invalid_request`). The body is empty
and the signature covers the path `/entities` without the query string. Both answer `200` with a list of
hits from the live catalog, with the ticker and name valid on `asOf` (today when absent):

```
[ { id, kind: asset|company|sector|driver|filing, ticker: string|null, name: string|null, score: int } ]
```

- **Search:** `GET /entities?q=<text>&asOf=<YYYY-MM-DD>&limit=<n>`: `q` non-empty, `asOf` optional,
  `limit` default 10, max 50 (else `422 invalid_request`). Ordered by score, then name. `score` is 3 for
  an exact ticker match (case-insensitive), 2 for a name prefix, 1 for a name that contains the text.
  Nothing matching gives `[]`. Search finds tickers and names, never ids.
- **Lookup by id:** `GET /entities?ids=<id>,<id>,…&asOf=<YYYY-MM-DD>`: 1 to 50 comma-separated ids, each
  `[a-z0-9_]+` (else `422 invalid_request`); `limit` does not apply. One hit per known id, in the order
  given, with `score` 0. Aliases are followed: the hit's `id` is the live id, which differs from the id
  asked for when that one was merged. Unknown ids are left out, so a caller that must tell which id
  became which asks for one id per call.

## Ad-hoc SQL

### POST /query

Body `QueryRequest`; answers `200 QueryResult`. For an agent exploring a run beyond the named reads.

```
QueryRequest { sql: string, runId: string|null, mask: string|null, limit: int (default 500, 1..2000),
               timeoutMs: int (default 15000, 1..30000) }
QueryResult  { runId, baseRunId: string|null, snapshotSeq: int, columns: [string], rows: [[value]], truncated: boolean }
```

- **Which run:** as for `/read` (`runId`, else the latest `done` run; `unknown_run`, `no_run`). `runId`,
  `baseRunId` and `snapshotSeq` name the run the SQL saw.
- **Tables:** the SQL runs on a fresh in-memory connection with two sealed files attached read-only.
  `run.*` is the run file: its computed tables, `run.run_info` (`run_id`, `scope`, `base_run_id`,
  `snapshot_seq`, `data_through`) and `run.snapshot` (one JSON column holding the authored snapshot the run
  was built from). `cat.*` is the catalog frozen when the run executed: `cat.entities`,
  `cat.entity_attrs` and `cat.aliases`. The live catalog is not visible. Unlike `/read`, `asOf` is not
  applied: the SQL filters `data_through` and dates itself.
- **Guards:**
  - exactly one statement, and it must be a `SELECT` (so no `INSERT`, `CREATE`, `SET`, `ATTACH`,
    `INSTALL`, `LOAD`, `PRAGMA`, `COPY` or `EXPORT`);
  - defence in depth: both files are attached `READ_ONLY`; `threads = 2`, `memory_limit = '1GB'`,
    external access (files, URLs, `read_csv` and friends) and extension auto-install/auto-load are off,
    and the configuration is locked before the SQL runs;
  - a timer interrupts the query at `timeoutMs` (DuckDB checks between vectors, so one value built in a
    single step, such as `range(20000000)`, can overrun it by seconds);
  - the rows are sized inside DuckDB, under the memory limit, before they reach the service; a query that
    needs more than the memory limit fails with `query_invalid` (an out-of-memory message);
  - at most two queries run at once in the service: a third waits up to 1 s, then `503 query_busy`;
  - at most `limit` rows and 256 KiB of compact JSON in `rows`, cut from the end with `truncated: true`;
    values are JSON-safe as for `/read`.
- **`mask`:** `/query` is never available in a replay window: any `mask` is `422 query_not_in_replay`
  (permanent), before any run is touched.
- **Errors:** `422 query_refused` (permanent; not one statement, not a `SELECT`, or external access),
  `422 query_invalid` (permanent; a parse, binder or runtime error, with DuckDB's message),
  `422 query_timeout` (`permanent: false`; retry with a cheaper query or a longer `timeoutMs`),
  `422 query_not_in_replay`, `422 unknown_run`, `422 no_run` (not permanent), `422 invalid_request`
  (bad body or bounds), `503 query_busy` and `503 read_failed` (not permanent).

## Schema

### GET /schema

Empty body, signed (path `/schema`). Answers `200`:

```
{ tables: [ { name: string, schema: 'run'|'cat', kind: 'causal'|'windowed'|'metadata'|'catalog',
              columns: [ { name: string, type: string } ] } ] }
```

The tables `POST /query` can see, `name` qualified as a query writes it. Columns are read from the
DDL itself (DuckDB `information_schema`), types as DuckDB names them (`VARCHAR`, `DATE`, ...), in
column order:

- `run.<table>` for each registered computed table, `kind` `causal` or `windowed`, with its declared
  columns followed by `run_id`, `data_through` (and `pit_date` when windowed);
- `run.run_info` and `run.snapshot`, `kind` `metadata`;
- `cat.entities`, `cat.entity_attrs` and `cat.aliases`, `kind` `catalog` (the frozen catalog; the live
  catalog's `runs` bookkeeping is not visible).

The Worker commits this answer as `workers/markets/src/analysis/schema.json` for `market.query`'s
description (ops are static; the service is not called at build time). A service test fails when the
file differs; regenerate it from `services/analysis` with
`uv run python -m analysis.schema > ../../workers/markets/src/analysis/schema.json`.

## Errors

`{"code": string, "message": string, "permanent": boolean}`.

| Status | Meaning                                                                                                                                                                                                                               |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 401    | `bad_signature`: headers missing, malformed, outside the window, or not matching                                                                                                                                                      |
| 404    | `unknown_run` on `GET /runs/{runId}` (`permanent: true`)                                                                                                                                                                              |
| 422    | a refusal: `invalid_request`, `unknown_read`, `query_refused`, `query_invalid`, `query_timeout` (not permanent), `query_not_in_replay`, `unknown_run` (permanent: the same request will never succeed), `no_run` (`permanent: false`) |
| 503    | a transient failure: retry later                                                                                                                                                                                                      |
