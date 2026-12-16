# workers/markets — working notes for agents

The market Worker: a team's authored market data (exposures, labels with memberships, and notes) on a desk object
with undo, MCP and OAuth for agents, the signed client of the analysis service
(`services/analysis`), and analysis runs sent to it through the desk's outbox (plus a nightly
full run, started by each desk object's own alarm). No web app in this project. Design:
`docs/superpowers/specs/2026-12-15-market-graph-design.md`; contract with the service:
`docs/developers/market-analysis-v1.md`.

## Layout

```
src/            the Worker (Cloudflare Workers + SQLite Durable Objects; config cloudflare.config.ts)
  index.ts        entry: the host's router; exports the objects (no scheduled(): Rules, the nightly)
  env.ts          the Worker env (bindings, settings, secrets) and the host config
  router.ts       routerEnv: a desk's id is its team's id (teamOf)
  kernel.ts       op input schemas, output types, Register/Names augmentation, change entities
  mcp.ts          the MCP name and instructions (agent documentation)
  scopes.ts       requireDesk (desk side), the `desk` scope kind, accessOf
  objects/        AccountObject (identity, personal teams, the index of desks in use),
                  DeskObject (one per team: authored tables, runs, change log, outbox delivery of
                  desk.indexed and run.start, the nightly alarm); stubs.ts, current.ts
  schema/         account.ts and desk.ts: the SQLite tables on each side; columns.ts
  analysis/       contract.ts (zod mirror of the service's wire models), client.ts (signed client,
                  setAnalysisServiceForTests), schema.json (a committed snapshot of GET /schema, the
                  table list in market.query's description)
  ops/            account.ts (desks.list, tokens), authored.ts (exposures, notes), labels.ts (labels,
                  memberships), list.ts (authored.list), market.ts (market.entities, market.read, market.query),
                  graph.ts (graph.neighbors), changes.ts, runs.ts (runs.start,
                  runs.list, runs.get, the internal runs.nightly; deliverRunStart)
  nightly.ts      the nightly's calendar (22:30 UTC on weekdays) and its ingest key
  snapshot.ts     authored snapshots as of a change sequence, rebuilt from the change log
  test/           helpers (sign-up, call through the router, a fake service over the fixtures)
drizzle/        account/ and desk/: one migration set per kind of object
scripts/e2e.ts  the end-to-end check against the real service (npm run e2e; README, Run it locally)
```

## Rules

- **New behaviour is an op** in `src/ops/` with its input in `src/kernel.ts`; authorize inside it
  (`requireDesk`; missing access answers `not_found`). Descriptions are agent documentation: units,
  where ids come from, side effects. `src/catalog.test.ts` snapshots the catalog
  (`src/__snapshots__/catalog.json`): review its diff, it is the public MCP API.
- **One desk per team**, ref `{ kind: 'desk', id: teamId }`, object `desk:<teamId>`. It starts on
  its first op; there is no create. The router reads the caller's role in that team on every call.
- **An op's `run` awaits only `ctx.db`.** The analysis service is called in `prepare` or from the
  outbox after commit (`run.start`: transient failures, a refused signature, a missing secret and
  non-service errors are noted on the run and thrown, so they are retried; other refusals fail the
  run without throwing). An exposure's entity ids are checked there: unknown ids (tickers
  included) are `bad_request` with the closest entities, an unreachable service is `unavailable`,
  and nothing unchecked is written.
- **The nightly is the desk object's own alarm** (`ownAlarmAt` / `onAlarm` in src/objects/desk.ts),
  22:30 UTC on weekdays. Never add a cron trigger: on open-compute a Worker with one gets a second
  deployment (`workers/study/README.md`), and nobody has confirmed that cron triggers fire there.
  The time it is next due is stored (`markets:nightlyAt`) and must not be computed from the clock
  in `ownAlarmAt`, which runs after every op. It is first set by a desk's next op, so a desk nobody
  has used since the deploy has no nightly until then.
- **Only the nightly starts an ingest** (a download of market data on the service): its `run.start`
  message carries `ingestKey`, and the delivery calls `startIngest`, then `startRun` with
  `afterIngest`. `runs.start` never does. A message without `ingestKey` must stay deliverable.
- **A desk is the service's `owner`:** every run (`run.start`), `/read` and `/query` carries the
  desk id as `owner`, and the service answers another owner's run as `unknown_run`. Never send a
  run id or base without the desk it came from.
- **Service reads** (`market.*`) call the service in `prepare` after `requireDesk(…, 'read')`; `run`
  re-checks access and returns the answer. `serviceCall` (src/ops/market.ts) maps a permanent
  `AnalysisServiceError` to `bad_request`, and a transient one or an operator fix
  (`OPERATOR_FIXES`: `bad_signature`, `unconfigured`) to `unavailable`. No op takes `mask`.
  After a service change to the tables, regenerate `src/analysis/schema.json` (see the contract doc's
  Schema section; the service's pytest fails when it is stale) and review the catalog snapshot.
- **Every authored write records its change** (`ctx.record`, before/after snapshots, `teamId` =
  the desk) and publishes `invalidate` on `scope:desk:<deskId>`. Snapshots of the authored data as
  of a change are rebuilt from the log, so a write that skips `ctx.record` is a bug. Summaries
  name the thing ("Exposure ZIM → WMT (input_cost)").
- **Runs are not authored data:** the `runs` table is never recorded in the change log and its
  rows cannot be undone; a run's snapshot comes from the log as of its `snapshot_seq`.
- **Agents undo only agents' changes** (`changes.revert` / `revertGroup` from mcp refuse a
  person's change with `forbidden`), as Study's.
- **Authored ids on the wire:** desk row ids (`newScopedId`, `<prefix>_desk.team_<14>.<14>`) fit the
  contract's `AuthoredId` (`[a-z0-9_.]{1,128}`; the service does not read their layout); entity
  ids, run ids, keys and the owner are `Id` (`[a-z0-9_]+`).
- **Entity ids are the service's** (`e_` + 16 characters), permanent, never tickers.
- **The Worker calls the service, never the reverse:** signed HTTP (`@nrvo/kernel/sign`), 5-minute
  window. A contract change updates `services/analysis`, `src/analysis/` and the contract doc in one
  commit.
- **Never import another Worker** or `@nrvo/kernel-pg` / `@nrvo/host-node`; only tests read
  `services/analysis/contract-fixtures` (biome enforces it).
- Schema changes: edit `src/schema/account.ts` or `src/schema/desk.ts`, then `npm run db:generate
  -w @nrvo/markets-worker`. Never edit generated migrations.
- Erasable TypeScript only; relative imports end in `.ts`.

## Tests

`npm test -w @nrvo/markets-worker` (Workers pool, fresh objects per test, no Postgres, no
service): `src/test/setup.ts` resets the analysis client; tests stub it with
`setAnalysisServiceForTests(fixtureAnalysis())`, a fake over
`services/analysis/contract-fixtures/entities.json`. Outbox deliveries are driven by hand: set the
desk's `outbox.next_at` to 0 and `runDurableObjectAlarm` (`src/runs.test.ts`); the nightly by
setting a fake `Date` (ahead of the real clock, so no alarm fires by itself) and running the same
alarm. Also `npm run typecheck -w
@nrvo/markets-worker` and `npm run lint` from the root.

End to end, against the real service and `cf dev` (not in CI): `npm run e2e -w
@nrvo/markets-worker`, set up as `README.md` (Run it locally) says. It only speaks HTTP RPC to the
Worker; it never imports Worker code.

Run and deploy: `README.md`. Design notes: `ARCHITECTURE.md`.
