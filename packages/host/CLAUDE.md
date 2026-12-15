# @nrvo/host — working notes for agents

The web host for apps on open-compute Workers: a thin router Worker plus two Durable Object base
classes. Sign-in, session cookies, agent tokens and the OAuth 2.1 server for MCP clients live in
the app's account object; each scope's data (a team's, say) lives in its own object. The MCP
endpoint and the RPC route are generated from the ops registry of `@nrvo/kernel`. The Postgres
twin is `packages/host-node` (frozen; AutoLogger and Study run on it until they move). Factory
(`workers/factory`) is the first app on this package.

## Layout

```
src/worker.ts    createWorkerApp: the Worker's Hono app (auth, OAuth, MCP, RPC routes, health);
                 ACCOUNT_PATHS lists what goes to the account object, the rest to the web app
src/router.ts    routeOp: run an op in its home object. Resolves the caller's role in the account
                 object on every call (never cached in a scope object), then calls the home
                 object over RPC; results cross RPC as envelopes ({ ok, data } | { ok: false,
                 error }) because an error thrown across a Durable Object call loses its code
src/account.ts   AccountObjectBase: identity, sessions, tokens, OAuth, teams and membership,
                 the account-homed ops; abstract hostConfig() and migrate()
src/scoped.ts    ScopedObjectBase: one object per scope, named `kind:id`; runOp (as a person, with
                 the role the router read) and runSystemOp (internal ops, as systemActor)
src/auth.ts, tokens.ts, oauth.ts, oauth-core.ts   sign-in, token hashing, OAuth endpoints, pure helpers
src/tokenOps.ts  registerTokenOps: tokens.list/create/revoke (web-only), with the app's descriptions
src/mcp.ts, mcpConfig.ts, coerce.ts, rpc.ts       MCP tools per op, configureMcp, RPC route
src/config.ts    HostConfig (public URL, sign-in options, naming); assertHostConfig
src/origin.ts    crossOriginProblem: the same-origin rule for cookie-authenticated writes
src/github.ts    appJwt: the GitHub App JWT for apps that act as a GitHub App
src/schema.ts    the host's identity tables (Drizzle; apps' account sets generate them)
src/outbox.ts    enqueue / drainOutbox: messages a scoped object owes another, sent after commit;
                 outboxSchema.ts is its table (in every scoped object's set that enqueues)
src/migrate.ts   migrateWithBaseline: an object's set, marking the baseline on DDL-made objects
src/testing.ts   (@nrvo/host/testing) the legacy DDL and schemaSnapshot, for upgrade tests only
test/            vitest in the Workers pool (@cloudflare/vitest-pool-workers), real objects
```

## Rules

- **Imports:** only `@nrvo/kernel`, `hono`, `drizzle-orm`, `zod`, `arctic`, the MCP SDK,
  `cloudflare:workers` and `node:*` built-ins (`nodejs_compat`, e.g. `node:crypto` in
  `github.ts`). It never imports a module, an app or a Worker, and never `@nrvo/kernel-pg` or
  `@nrvo/host-node` (lint enforces it). An app hands its config, ops and object classes in.
- **No module-level database handle.** Several object instances can share an isolate: every query
  goes through the `db` of the object or of the op context.
- **An op runs in its home object** (`OpDef.home`; no home means the account object). One storage
  transaction holds the writes and their change-log entries; a throw leaves nothing and sends
  nothing. `run` may await only storage; external I/O belongs in `prepare` (before) or
  `afterCommit` (after). Objects run one op transaction at a time (`createOpQueue`).
- **Scoped ids** (`newScopedId`, `homeOfId`) name their home object, so the router needs no lookup;
  a hand-edited id naming another scope fails the role check and answers `not_found`.
- **One object never reads another's storage;** cross-object work is an RPC call to the owner.
- **Surfaces:** the router takes the caller's surface from how they signed in, never from the
  request. `'internal'` ops are server-only (Worker routes, Workflows) and answer `not_found` on
  every public surface. They run either as a person, through `routeOp(..., 'internal')` (the
  home object's `runOp`, with the role the router read), or as the system, through
  `ScopedObjectBase.runSystemOp` (`systemActor`, no role).
- **Cookie-authenticated writes** (any method but GET and HEAD carrying the session cookie) are
  accepted only from the app's own origin (`origin.ts`: `Sec-Fetch-Site` same-origin or none, or
  else `Origin` equal to the public URL's): sibling Workers on open-compute are same-site.
  `/api/rpc` takes `application/json` only (415). Bearer callers are unaffected.
- **Tables come from generated migrations.** The bases create no tables: each object's
  `migrate()` runs its app's set, and an app's Drizzle config for its account object includes
  `packages/host/src/schema.ts` and `packages/kernel/src/schema.ts` (a scoped object's, the
  kernel's). A change to either schema file regenerates every Workers app's sets and the host's
  test sets (`npm run db:generate -w @nrvo/host`); never edit a generated migration.
  `migrateWithBaseline` is only for apps whose objects predate this (Factory): it marks the set's
  baseline on objects the old DDL made.
- **Cross-object writes after commit go through the outbox:** `enqueue(ctx.db, { kind, payload })`
  in the op; the object overrides `deliver(kind, payload)` (idempotent: an RPC to the receiver).
  The base delivers after each op and from `alarm()`, oldest first, retrying with backoff
  (2^attempts s, at most 10 min); a message is never dropped and its payload is never logged.
  An op that leaves messages also arms the alarm in its own commit (30 s), so a crash before
  delivery cannot strand them. An object with an outbox gives the base its only alarm: a subclass
  that needs a deadline of its own returns it from `ownAlarmAt()` and does its work in
  `onAlarm()`; the base keeps the alarm at the earlier of the two (never override `alarm()`).
  `afterCommit(task, { required: true })` is for follow-up work whose failure the caller must see.
- **Long-polls** cannot carry an `AbortSignal` across RPC: they end at their own deadline.
- Erasable TypeScript only; relative imports end in `.ts`.

## Testing

`npm test -w @nrvo/host`: no Postgres needed. Tests use `test/worker.ts` and `test/ops.ts`
(a tiny app) in the Workers test pool. Cover role checks, cross-scope ids and the failed-op
rollback whenever you change the router or the object bases.
