# @nrvo/kernel — working notes for agents

The base every app builds on for Workers and SQLite Durable Objects: the ops registry (`defineOp`,
`executeOp`, `Ctx`, `Actor`), errors, ids, scoped ids, the change log with undo, scopes, the
in-object realtime bus and the per-object op queue. The Postgres twin is `packages/kernel-pg`
(frozen; AutoLogger and Study run on it until they move). Host: `packages/host`.

- **Imports:** its own files, `zod`, `drizzle-orm`, `cloudflare:workers` and `node:*` built-ins
  (the Workers' `nodejs_compat`, e.g. `node:crypto` in `ids.ts`) only. Never the host, a
  module, an app or a Worker, and never `@nrvo/kernel-pg` (lint enforces it).
- **Knows no app nouns.** Apps plug in through `Register`/`Names` augmentation and the `register*`
  hooks.
- **Ops** declare `surfaces` (`'web'`, `'mcp'`, `'companion'`, or `'internal'` alone: server-only,
  checked by `opServes`, run as `systemActor`) and optionally `home` (the object they run in).
  `run` is one storage transaction: await only `ctx.db` there; external I/O goes in `prepare` or
  `afterCommit`. `createOpQueue` serialises op transactions per object, so an op never calls
  `executeOp` on its own object.
- **Signing:** `sign.ts` (`@nrvo/kernel/sign`) signs and verifies HMAC requests between a Worker and
  its services (`services/fetch`, `services/analysis`); WebCrypto only.
- **Ids:** `newScopedId(prefix, home)` / `homeOfId(id)` make ids that name their home object.
- **`changes` comes from `src/schema.ts` through generated migrations:** every Workers app's
  Drizzle config includes it, so each object's set creates it. A change here regenerates every
  Workers app's sets and the kernel's test set (`npm run db:generate -w @nrvo/kernel`).
- A failed op leaves no rows, no change entries and sends no realtime message.
- **The change log is append-only:** rows of `changes` are never deleted and an object's database
  is never vacuumed, because apps use a change's SQLite rowid as a sequence (Markets' authored
  snapshots are "as of change `seq`", and the analysis service keeps that number). Deleting the
  newest change would let its rowid be reused; a `VACUUM` may renumber them.
- Tests: `npm test -w @nrvo/kernel` (Workers pool, no Postgres).
