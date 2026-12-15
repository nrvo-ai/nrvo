# workers/markets — working notes for agents

The market Worker: a team's authored market data (exposures, labels with memberships, and notes) on a desk object
with undo, MCP and OAuth for agents, and the signed client of the analysis service
(`services/analysis`). No web app in this project. Design:
`docs/superpowers/specs/2026-12-15-market-graph-design.md`; contract with the service:
`docs/developers/market-analysis-v1.md`.

## Layout

```
src/            the Worker (Cloudflare Workers + SQLite Durable Objects; config cloudflare.config.ts)
  index.ts        entry: the host's router; exports the objects
  env.ts          the Worker env (bindings, settings, secrets) and the host config
  router.ts       routerEnv: a desk's id is its team's id (teamOf)
  kernel.ts       op input schemas, output types, Register/Names augmentation, change entities
  mcp.ts          the MCP name and instructions (agent documentation)
  scopes.ts       requireDesk (desk side), the `desk` scope kind, accessOf
  objects/        AccountObject (identity, personal teams), DeskObject (one per team: authored
                  tables, change log, outbox); stubs.ts, current.ts
  schema/         account.ts and desk.ts: the SQLite tables on each side; columns.ts
  analysis/       contract.ts (zod mirror of the service's wire models), client.ts (signed client,
                  setAnalysisServiceForTests)
  ops/            account.ts (desks.list, tokens), authored.ts (exposures, notes), labels.ts (labels,
                  memberships), graph.ts (graph.neighbors), changes.ts
  test/           helpers (sign-up, call through the router, a fake service over the fixtures)
drizzle/        account/ and desk/: one migration set per kind of object
```

## Rules

- **New behaviour is an op** in `src/ops/` with its input in `src/kernel.ts`; authorize inside it
  (`requireDesk`; missing access answers `not_found`). Descriptions are agent documentation: units,
  where ids come from, side effects. `src/catalog.test.ts` snapshots the catalog
  (`src/__snapshots__/catalog.json`): review its diff, it is the public MCP API.
- **One desk per team**, ref `{ kind: 'desk', id: teamId }`, object `desk:<teamId>`. It starts on
  its first op; there is no create. The router reads the caller's role in that team on every call.
- **An op's `run` awaits only `ctx.db`.** The analysis service is called in `prepare` (or, later,
  from the outbox after commit). An exposure's entity ids are checked there: unknown ids (tickers
  included) are `bad_request` with the closest entities, an unreachable service is `unavailable`,
  and nothing unchecked is written.
- **Every authored write records its change** (`ctx.record`, before/after snapshots, `teamId` =
  the desk) and publishes `invalidate` on `scope:desk:<deskId>`. Snapshots of the authored data as
  of a change are rebuilt from the log, so a write that skips `ctx.record` is a bug. Summaries
  name the thing ("Exposure ZIM → WMT (input_cost)").
- **Agents undo only agents' changes** (`changes.revert` / `revertGroup` from mcp refuse a
  person's change with `forbidden`), as Study's.
- **Authored ids on the wire:** desk row ids (`newScopedId`) are the contract's `AuthoredId`
  (`<prefix>_desk.team_<14>.<14>`); entity ids, run ids and keys are `Id` (`[a-z0-9_]+`).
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
`services/analysis/contract-fixtures/entities.json`. Also `npm run typecheck -w
@nrvo/markets-worker` and `npm run lint` from the root.

Run and deploy: `README.md`. Design notes: `ARCHITECTURE.md`.
