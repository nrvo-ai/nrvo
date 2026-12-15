# Market analysis contract v1

The contract between the markets Worker (`workers/markets/src/analysis/`) and the analysis service
(`services/analysis`). The Worker is the only caller; the service never calls the Worker. A change
updates the service, the Worker's mirror and this document in one commit. This version covers
signing, `/healthz`, the error shape and `/runs`; later versions add reads and queries.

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

## Errors

`{"code": string, "message": string, "permanent": boolean}`.

| Status | Meaning |
| --- | --- |
| 401 | `bad_signature`: headers missing, malformed, outside the window, or not matching |
| 404 | `unknown_run` (`permanent: true`) |
| 422 | a permanent refusal: the same request will never succeed (`invalid_request`: the body does not match the contract) |
| 503 | a transient failure: retry later |
