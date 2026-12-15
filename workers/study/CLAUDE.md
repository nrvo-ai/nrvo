# workers/study — working notes for agents

Study on Workers: the same app as Postgres Study (`apps/study`), moving to open-compute in steps.
This Worker runs Study's own ops (me, teams, tokens, spaces, changes, jobs), the documents
module's Workers copy (`@nrvo/documents/workers`: the allowlist, documents, snapshots, feeds),
the knowledge module's Workers copy (`@nrvo/knowledge/workers`: space wikis in the space objects,
the team wiki and the team index in a team object), MCP and OAuth, and serves the Study web app
(`apps/study/web`). Recordings, search by meaning and `knowledge.export` are not ported yet
(plans 2a-4b, 2a-4c, 2b): `/api/capabilities` reports `ported`, and the web app hides recordings
and exports.
Design: `docs/superpowers/specs/2026-12-14-plan-2a-study-on-workers-design.md`.

## Layout

```
src/            the Worker (Cloudflare Workers + SQLite Durable Objects; config cloudflare.config.ts)
  index.ts        entry: the host's router, /api/capabilities; exports the objects
  env.ts          the Worker env (bindings, settings, secrets) and the host config
  router.ts       routerEnv: a space's team comes from the account's index (teamOfSpace)
  kernel.ts       Register/Names augmentation; op inputs from @nrvo/study-server/contract
  mcp.ts          Study's MCP name and instructions (verbatim from Postgres Study)
  objects/        AccountObject (identity, personal teams, the index of spaces), SpaceObject (one
                  space: its row, jobs, wiki, change log, outbox), TeamObject (one team: its
                  shared wiki, the team index, change log, outbox); stubs.ts, current.ts
  knowledge.ts    Study as host of @nrvo/knowledge/workers (access, the team object, the
                  documents a page cites, wiki messages between objects)
  schema/         account.ts and space.ts: Study's SQLite tables on each side
  scopes.ts       requireTeam (account side), requireSpace (space side)
  ops/            Study's own ops; index.ts registers them (and the documents module's)
  documents.ts    Study as host of @nrvo/documents/workers (spaces, realtime, jobs, approval rule)
  fetchService.ts the signed client of services/fetch (FETCH_URL, FETCH_SECRET); a test hook
  flows/          Workflows: DocFetchFlow (fetch, store in R2, extract), FeedPollFlow; steps.ts
                  (shared rules). Feeds are polled from each SpaceObject's own alarm.
drizzle/        account/, space/ and team/: one migration set per kind of object
scripts/        smoke.mjs (deployed checks), postgres-catalog.mjs (the parity snapshot)
```

## Rules

- **Same ops as Postgres Study:** names, inputs, outputs, descriptions, surfaces, authorization
  and trust rules. Inputs come from `@nrvo/study-server/contract` (its only allowed import from
  `apps/study`; biome enforces it); descriptions are copied verbatim from
  `apps/study/server/src/ops/study.ts`. `src/catalog.test.ts` checks them against
  `src/__snapshots__/postgres-catalog.json` (`node scripts/postgres-catalog.mjs` rewrites it).
  One exception, listed there with its reason: `wiki.move` gives the moved page a new id (a page
  id names its object), and its description says so.
- **Never import another Worker** or `@nrvo/kernel-pg` / `@nrvo/host-node`.
- **A space lives in its own object;** the account object keeps the index of spaces (team, code,
  the space's latest record). The router reads a space's team from the index; an id it does not
  know answers `not_found`. A code is unique per team in the index.
- **The space object reports to the index through the outbox** (`space.indexed` at creation,
  `space.updated` on every settings or proposal change), never by writing the account's tables.
- **spaces.create** runs in the account: it writes the index row (uninitialized), then starts the
  space object (`SpaceObject.init`, a required after-commit task) and marks the row initialized
  itself before answering (the space's `space.indexed` report is the durable redelivery). A
  failed start answers `unavailable`; the same create again finishes it. Uninitialized rows are
  never listed.
- **Jobs are rows in the space's `jobs` table** started through the outbox (`job.start` →
  `env.<FLOW>.create({ id: jobId })`, "already exists" counts as delivered). A Workflow calls the
  space only through `SpaceObject.jobStep` (internal `documents.job*` / `sources.*` ops, as the
  system); a step returns summaries, never fetched bytes or text (bytes go to R2, text straight
  to the space). A step that fails for good calls `documents.jobFailed`: a job never stays running.
- **Feeds poll themselves:** `SpaceObject.ownAlarmAt` keeps the object's alarm (shared with the
  outbox, `@nrvo/host`) at the next feed due, at least a minute ahead; `onAlarm` runs
  `sources.sweep`. No cron trigger (it breaks Workflows on the local daemon, README.md).
- **The Worker never parses fetched bytes:** fetching, robots.txt, extraction and feed parsing
  happen in `services/fetch`, over signed HTTP (`@nrvo/documents/service`).
- Trust decisions are human: `spaces.update` and the other web-only ops never get `'mcp'`.
- Schema changes: edit `src/schema/account.ts` or `src/schema/space.ts`, then `npm run
  db:generate -w @nrvo/study-worker`. Never edit generated migrations. The sets also create the
  host's identity tables, the kernel's change log and the host's outbox.
- Tests run in the Workers pool (`npm test -w @nrvo/study-worker`), on fresh objects per test.
  Jobs start no Workflow in tests (`src/test/setup.ts`) unless a test asks
  (`setJobStartForTests(null)`), with a fake fetch service (`setFetchServiceForTests`).

Run and deploy: `README.md`. Design notes: `ARCHITECTURE.md`.
