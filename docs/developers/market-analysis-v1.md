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
receives, with no normalization. Ids on the wire are `[a-z0-9_]`, so a path never needs
percent-encoding. An empty body hashes the empty string. A
timestamp more than 300 s from the service's clock is refused. The TypeScript side is
`packages/kernel/src/sign.ts`, the Python side `services/analysis/src/analysis/sign.py`. Test
vector: secret `test-secret`, `POST`, `/runs`, ts `1700000000000`, body `{"a":1}` gives
`d145f6f58e676b7fafdd4e69fe44aac3302caf4a886a6b90fad9d412a62f63e3`.

## GET /healthz

Unsigned. `200 {"ok": true}`.

## Runs

Wire JSON is camelCase. Dates are `YYYY-MM-DD` (a real date); times are ISO 8601 UTC with
milliseconds and a literal `Z` (`2026-12-15T22:30:00.000Z`; no offsets, no naive times). Every id and
the `key` match `[a-z0-9_]+`. Anything else answers `422 invalid_request`. Fixtures: `services/analysis/contract-fixtures/snapshot.json` and
`run-request.json`.

### POST /runs

Body `RunRequest`:

```
{ key: string, scope: "full" | "authored", baseRunId: string | null, snapshot: AuthoredSnapshot }
AuthoredSnapshot { seq: int, at: string (ISO time), exposures: [Exposure], labels: [Label],
                   memberships: [Membership], referencedRunIds: [string] }
Exposure   { id, fromId, toId, kind: supplier|customer|input_cost|competitor|holding|route|other,
             effect: positive|negative|unknown, strength: number 0..1, citationDate: string|null, knownAt }
Label      { id, name, level: int >= 0, specialist: string, weighting: "equal", knownAt }
Membership { labelId, memberKind: asset|label, memberId, since: string|null, until: string|null, knownAt }
```

Answers `200` with a `Run` at once; the run executes later, one at a time, on the service:

```
Run { runId, key, scope, baseRunId: string|null, snapshotSeq: int,
      status: queued|running|done|failed, startedAt, finishedAt: string|null, error: string|null,
      orphans: [ { source: "exposure"|"membership", id, entityId } ] }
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
  `membership` orphans (asset members only) carry the `labelId` as `id` and the `memberId` as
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

`GET /entities?q=<text>&asOf=<YYYY-MM-DD>&limit=<n>`: `q` required and non-empty, `asOf` optional,
`limit` default 10, max 50 (else `422 invalid_request`). The body is empty and the signature covers the
path `/entities` without the query string. Searches the live catalog, values valid on `asOf` (today
when absent), and answers `200` with a list ordered by score, then name:

```
[ { id, kind: asset|company|sector|driver|filing, ticker: string|null, name: string|null, score: int } ]
```

`score` is 3 for an exact ticker match (case-insensitive), 2 for a name prefix, 1 for a name that
contains the text. Nothing matching gives `[]`.

## Errors

`{"code": string, "message": string, "permanent": boolean}`.

| Status | Meaning |
| --- | --- |
| 401 | `bad_signature`: headers missing, malformed, outside the window, or not matching |
| 404 | `unknown_run` on `GET /runs/{runId}` (`permanent: true`) |
| 422 | a refusal: `invalid_request`, `unknown_read`, `unknown_run` (permanent: the same request will never succeed), `no_run` (`permanent: false`) |
| 503 | a transient failure: retry later |
