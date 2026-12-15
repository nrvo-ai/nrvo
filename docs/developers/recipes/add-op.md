# Add an op

For new or changed server behaviour in AutoLogger (`apps/autologger/server`, sections 1–5) or
Study (`apps/study/server`, section "Study"). Ops owned by a module (`wiki.*`, `transcript.*`,
`documents.*`, `media.*`) live in that package: read its `CLAUDE.md` and recipes. A new table or
column comes first: [schema-change.md](schema-change.md). A screen that calls the op:
[web-feature.md](web-feature.md). A Companion button: `apps/autologger/companion/CLAUDE.md`.

Every capability is one op. HTTP RPC (`POST /api/rpc/<name>`), MCP tools (`<name>` with `.` →
`_`) and the Companion socket all dispatch through the registry: never add a REST route for a
feature. The rules are in the root `CLAUDE.md` and `ARCHITECTURE.md` and in each app's
`CLAUDE.md`; this is the order of work.

## 1. Contract — `apps/autologger/contract/src/ops.ts`

- Add the Zod input schema to `opInputs` under the op name (`domain.verb`, e.g. `topics.merge`).
  Reuse the local helpers (`id`, `name`, `sec`, `timecode`). Bound every string and array.
- Add the output type to `OpOutputs`. Entity shapes live in `entities.ts`; add fields there
  rather than inventing ad-hoc objects. The compile-time check at the bottom of `ops.ts` fails
  until both sides exist.

## 2. Implementation — `apps/autologger/server/src/ops/<domain>.ts`

```ts
defineOp({
  name: 'topics.merge',
  description: '…for an LLM reading the MCP tool list: units, where ids come from, side effects…',
  kind: 'write', // 'read' ops get readOnlyHint in MCP
  surfaces: ['web', 'mcp'], // add 'companion' only if hardware needs it
  async run(ctx, input) {
    const { session } = await requireSession(ctx, input.sessionId, 'write');
    // … ctx.db is the transaction …
    await ctx.record({
      entity: 'topic',
      entityId,
      kind: 'update',
      summary,
      showId: session.showId,
      sessionId: session.id,
      before: snapshot(prev),
      after: snapshot(next),
    });
    ctx.publish(sessionTopic(session.id), changeMessage('topic', 'upsert', id, entity));
    return entity;
  },
});
```

- **Authorize first** with `requireSession` / `requireShow` / `requireTeamRole`
  (`apps/autologger/server/src/core/authz.ts`). Missing access is `not_found`.
- **Record every content write** with `snapshot(...)` before/after (kernel `op.ts`). A new
  entity kind needs a `TABLES` entry in `apps/autologger/server/src/ops/changes.ts` (see
  `packages/kernel-pg/recipes/change-entity.md` for the change-entity options).
- **Publish** with `ctx.publish` (sent after commit); use `invalidate` when many rows change.
  Session content goes on `sessionTopic(id)`, show-level things (jobs, sessions, compilations,
  changes, devices) on `showTopic(id)` (`core/bus.ts`; message types in the contract's `ws.ts`).
- Side effects that must only happen after commit (deleting S3 objects, waking the worker) go in
  `ctx.afterCommit(task)`.
- Throw the kernel's error helpers (`badRequest`, `conflict`, `unavailable`, … from
  `@nrvo/kernel-pg`, defined in `packages/kernel-pg/src/errors.ts`).
- Map rows to entities in `ops/map.ts`; never return raw rows.
- A new domain file is imported in `ops/index.ts`. Append it: import order is the MCP tool
  order, which agents and tests see. Never rename an existing op.
- Each op runs in one `db.transaction` (pool of 10, `apps/autologger/server/src/db/client.ts`). Never do slow
  external work (yt-dlp, HTTP, sleeps) in `run`: put it in `prepare(actor, input)`, which runs
  before the transaction (authorize there too; `run` re-authorizes and gets the result as its
  third argument). Long-polling reads use `watch(input, signal)`, which waits on the bus and
  re-runs the op (see `jobs.list`).
- Large or bulk agent-facing outputs take `compact` (the shared `compact` schema in
  `apps/autologger/contract/src/ops.ts`): add the compact shape to `CompactOpOutputs` (not a union in
  `OpOutputs`), so `OpResult<N, I>` types callers by their input. `executeOp` makes compact the
  default for MCP and bearer-RPC callers; web and Companion keep `compact: false`. Say so in the
  description, and in tests an `asAgent` call that checks the full shape passes `compact: false`.
- Rows inserted in one transaction share `now()`; give batches explicit, increasing timestamps
  when order matters (see `enqueueJob`'s `at` in `apps/autologger/server/src/media/jobs.ts`).

## 3. Test — `apps/autologger/server/src/test/*.test.ts`

Use the harness (`studio()`, `makeUser()`, `asAgent()`, `call()`, `failsWith()` in
`harness.ts`): one happy path, one permission failure, one undo if it writes content. Keep it
lean. Run `npm test -w @autologger/server` against your own `TEST_DATABASE_URL`.

## 4. Web (if user-facing)

Call it with `rpc('<name>', input)` (`apps/autologger/web/src/api/rpc.ts`) and add a query or mutation hook
in `apps/autologger/web/src/api/queries.ts`. Live updates arrive through `apps/autologger/web/src/api/live.ts` (session
socket) and `liveShow.ts` (show socket). Screens: `docs/developers/recipes/web-feature.md`.

## 5. Other callers

- **MCP:** `SERVER_INSTRUCTIONS` in `apps/autologger/server/src/mcp/server.ts` and `mcp/prompts.ts` name
  tools; update them when a workflow tool is added or renamed. `destructiveHint` comes from the
  `destructive` regex in `server.ts`: name destructive ops with a matching verb.
- **Importer:** `apps/autologger/importer/autologger-import.mjs` is an untyped RPC client (`media.*`,
  `compilations.*` uploads, playlist import). If those ops' inputs or outputs change, update it
  and run `npm test -w @autologger/importer`.
- **Companion:** ops with the `companion` surface → `apps/autologger/companion/CLAUDE.md`.
- **User plugin:** if an `autologger` plugin skill names the op, update it in `packages/skills/autologger/`
  and run `npm run build -w @nrvo/skills`.

## Study — `apps/study/server`

The same rules, in Study's files:

- Input schema in `apps/study/server/src/contract.ts` (`studyOwnOpInputs`; the output type goes in
  `StudyOpOutputs`, a bulk shape in `StudyCompactOpOutputs`). Bound every string and array.
- `defineOp` in `apps/study/server/src/ops/study.ts` (recordings: `ops/recordings.ts`); a new file
  is imported in `ops/index.ts` after the existing ones (that order is the MCP tool order).
- Authorize with `requireSpace(ctx, spaceId, 'read' | 'write' | 'manage')` or `requireTeam`
  (`apps/study/server/src/scopes.ts`); missing access is `not_found`. Trust decisions stay
  human-only: web surface only, never `mcp` (see `apps/study/CLAUDE.md`).
- Record writes with `ctx.record` and before/after snapshots; a new entity kind needs a
  `registerChangeEntity` (`packages/kernel-pg/recipes/change-entity.md`). Publish with `ctx.publish`.
- MCP: instructions, prompts and the `destructive` pattern are in `apps/study/server/src/mcp.ts`.
- Tests: `apps/study/server/src/*.test.ts` (`study.test.ts` is the harness to copy: real Postgres
  in a sibling `_study` database, a signed-in actor, calls through the registry).
  Run `npm test -w @nrvo/study-server`.
- Web: `apps/study/web/CLAUDE.md`.

## Verify

Your own `TEST_DATABASE_URL` (a feature lead's stack provides `test_database_url`):

1. `npm run typecheck && npm run lint` (all workspaces; bad front matter in `docs/` fails the web
   build).
2. The tests of every app the op reaches: `npm test -w @autologger/server` for AutoLogger's own
   ops, `npm test -w @nrvo/study-server` for Study's own ops; an op in a module package
   (`wiki.*`, `transcript.*`, `media.*`) runs the module's suite (`npm test -w @nrvo/knowledge`,
   `@nrvo/transcripts` or `@nrvo/media`) plus **both** apps' suites, because both register it;
   `documents.*` ops: `npm test -w @nrvo/documents` and Study's suite (AutoLogger does not use
   the documents module).
3. For an MCP-exposed op, have the `nrvo-dev:architecture-reviewer` agent diff the MCP tool list
   and read the tool as an agent sees it. To call it on a live stack, see
   `apps/autologger/server/recipes/mcp-smoke.md`.
4. If users or agents rely on the change, update the matching page under
   `apps/autologger/docs/guide/`, `apps/autologger/docs/agents/`, `apps/study/docs/` or
   `docs/developers/` in the same PR.

Report: op name, surfaces, files changed, tests run and their result.
