# Markets on Workers — architecture

```
agent (MCP) ──► Worker (router: auth, OAuth, MCP, /api/rpc; no assets)
cron 22:30 UTC ─► scheduled()      │ routeOp
 weekdays         │ desks()        │
        ┌─────────┴────────────────┴─┐
 AccountObject (singleton)  ◄──────── DeskObject (desk:<teamId>, one per team)
 users, teams, tokens, OAuth  outbox  exposures, labels, memberships, notes, runs,
 personal_teams, desk_index   desk.   changes (the change log), outbox
                              indexed  │ prepare, and the outbox's run.start:
                                       │ signed HTTP (src/analysis/client.ts)
                                       ▼
                              services/analysis (Python): entities, runs, reads
```

Design: `docs/superpowers/specs/2026-12-15-market-graph-design.md` (build order item 1).
Contract: `docs/developers/market-analysis-v1.md`.

- **Homes.** Account ops (`desks.list`, tokens) run in the account object. Every desk op takes a
  `deskId`, the id of the team that owns the desk, and runs in `desk:<teamId>`; `changes.revert`
  and `changes.revertGroup` are homed by their change or group id, a scoped id naming the desk.
- **Authorization.** The router reads the caller's role in the desk's team on every call (owners
  and admins manage, members write); a caller outside the team gets `not_found` before the desk
  is called. The desk checks the role it was given again (`requireDesk`).
- **Desks start lazily.** A desk has no row of its own: its object starts on the first op that
  names it. On that first op it reports itself once (a flag in its storage) to the account
  object's `desk_index` through its outbox (`desk.indexed`, as Study's spaces report to their
  index); `AccountObject.desks()` lists the indexed desks whose team still exists.
- **Authored data** is the source data of the analysis: exposures (directed links between the
  service's reference entities, with kind, effect, strength, citation date and citations), labels
  and their memberships (a hierarchy with valid time), notes and write-ups. Every write records
  its change with before/after snapshots, so it can be undone (the kernel's generic restore), and
  so the authored state as of any change can be rebuilt from the log: that is what a run is
  computed from (a snapshot with its sequence, sent to the service).
- **Entity ids are checked where they are written.** `exposures.upsert` looks each id up with the
  service in `prepare` (one id per call, so an alias's live id is known to be its own); an
  unknown id is refused with the closest matches, an alias is stored as its live id, and an
  unreachable service refuses the write. The op's transaction then only writes.
- **The service.** The Worker is its only caller and signs every request (HMAC over method, path,
  timestamp and body hash; `@nrvo/kernel/sign`). `src/analysis/contract.ts` mirrors the wire
  models; answers are checked against it, and every failure says whether a retry can help
  (`AnalysisServiceError.permanent`).
- **Runs.** `runs.start` (scope `full` or `authored`) only writes: a `runs` row, `queued`, with
  `snapshot_seq` = the desk's current change sequence, and an outbox message `run.start`. After
  commit the desk delivers it (`deliverRunStart`, src/ops/runs.ts): it rebuilds the authored
  snapshot as of `snapshot_seq` (src/snapshot.ts), so writes after the request are not in the run,
  and calls `POST /runs` with key = the row id with `.` as `_` (`runKey`; the service is
  idempotent by key, so a delivery sent twice starts one run). Accepted: `service_run_id` is
  stored and the row is `started`. Transient failure (unreachable, timeout, 5xx), a refused
  signature (`bad_signature`: the secrets differ or the clocks are more than 5 minutes apart), no
  secret set (`unconfigured`) or any error that is not the service's: the row stays `queued` with
  the reason in `error`, the delivery throws and the outbox retries with backoff (2^attempts s,
  at most 10 min), so the run starts once the operator fixes it; while it waits, the run.start
  holds back later messages of the desk's outbox. Any other refusal (no base run, a contract
  mismatch): the row is `failed` with the service's message and the outbox moves on. `runs.get` asks the service
  for its `Run` in `prepare` and answers without it (`serviceError`) when the service cannot be
  reached; for a queued run it shows the outbox's attempts and next try. Runs are bookkeeping,
  not authored data: they are not in the change log and cannot be undone. Each change publishes
  `invalidate` (entity `run`) on the desk's topic.
- **Nightly full runs.** The cron `30 22 * * 1-5` (22:30 UTC on weekdays, after the US close)
  calls `scheduled()`, which reads `AccountObject.desks()` and runs the internal op
  `runs.nightly` on each desk as the system (`runSystemOp`, attributed `system:nightly`): the
  same as `runs.start` with scope `full`, except that while a system-requested full run is still
  `queued` it returns that run instead of queuing another (no backlog after an outage, or when
  the cron fires twice). The kernel keeps internal ops apart from client ones, hence the second op.
- **Reads for agents** (`src/ops/market.ts`, `src/ops/list.ts`). `market.entities` (search by
  ticker or name, or lookup by id: the source of entity ids), `market.read` (named reads with
  `asOf`) and `market.query` (guarded SQL over `run.*` and `cat.*`) are read ops: `prepare` checks
  `requireDesk(…, 'read')` and then calls the service, `run` checks access again and returns the
  answer, so the transaction awaits only `ctx.db`. One helper maps service errors for all three: a
  permanent refusal is `bad_request` with the service's message, a transient failure is
  `unavailable`. Limits are in the input schemas (entities ≤ 50, read and query ≤ 2000 rows,
  query timeout ≤ 30 s); no op has `mask`. Every answer carries `runId`, `baseRunId` and
  `snapshotSeq`. `market.query`'s description lists the tables from `src/analysis/schema.json`, a
  committed snapshot of `GET /schema` (ops are static; the service is not called at build time);
  the service's pytest compares the file with its live answer, so a table change that skips
  regenerating it fails CI. `authored.list` pages the desk's own exposures, labels, memberships
  (optionally of one label) and notes, newest-updated first (cursor `<updatedAt ms>:<id>`), with
  no service call: it is how agents read notes, write-ups and other specialists' labels.
