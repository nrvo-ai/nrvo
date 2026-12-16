# Nrvo — Architecture

Nrvo is a kernel for building agent-native apps. An app defines each capability once, as an op;
the platform serves it to the app's web client (HTTP RPC), to AI agents (MCP tools) and to other
clients (WebSockets), with sign-in, authorization, an undoable change log, realtime updates and a
job queue built in. Reusable **modules** (knowledge, transcripts, media, documents) add whole
features an app switches on by implementing a small host interface.

**Apps never call an LLM.** (They may call an embedding model, which only turns text into vectors
for search by meaning.) External agents connect over MCP, act as the user who authorised them, and
every write they make is attributed and can be undone.

There are two platforms. New apps run on **open-compute Workers**: `packages/kernel` and
`packages/host` (Hono Workers, SQLite Durable Objects, Workflows); Factory is the first.
AutoLogger and Study still run on the Postgres platform (`packages/kernel-pg`,
`packages/host-node`) until they move; the sections below on Postgres, jobs and migrations
describe that platform. This file covers the platform. Each app documents itself: AutoLogger in
[apps/autologger/ARCHITECTURE.md](apps/autologger/ARCHITECTURE.md), Study in
[apps/study/docs/study-variant.md](apps/study/docs/study-variant.md), Factory in
[workers/factory/ARCHITECTURE.md](workers/factory/ARCHITECTURE.md). The design history of the
split into kernel, modules and apps is [docs/developers/platform-modules.md](docs/developers/platform-modules.md).

## Decisions (fixed)

| Area               | Decision                                                                                                                                                                                                                                                                          |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Language / runtime | TypeScript, Node ≥ 22, npm workspaces. Server code runs on Node type stripping (erasable TypeScript only, `.ts` relative imports)                                                                                                                                                 |
| Server             | Hono on `@hono/node-server`, WebSockets via `ws`                                                                                                                                                                                                                                  |
| Web                | Vite + React 19 SPA per app, Tailwind v4, shadcn-style primitives on `@base-ui/react` (`@nrvo/ui`), TanStack Query                                                                                                                                                                |
| DB                 | Plain Postgres 17+ with pgvector, Drizzle ORM + drizzle-kit migrations. Authorization lives in the ops layer (no RLS)                                                                                                                                                             |
| Auth (humans)      | Google OAuth, DB-backed session cookie; an instance superadmin approves new sign-ups. `DEV_LOGIN=1` enables a dev-only email login                                                                                                                                                |
| Auth (agents)      | OAuth 2.1 authorization server (DCR + PKCE + refresh) **and** personal access tokens. Both act as the user                                                                                                                                                                        |
| Storage            | S3-compatible object storage via presigned URLs (`@nrvo/kernel-pg/storage`)                                                                                                                                                                                                       |
| Jobs               | Postgres `kernel.jobs` table, `FOR UPDATE SKIP LOCKED`; each app runs its own worker process                                                                                                                                                                                      |
| Realtime           | In-process bus + Postgres `LISTEN/NOTIFY`, so worker writes reach WebSocket clients                                                                                                                                                                                               |
| Search by meaning  | Optional: an OpenAI-compatible embeddings endpoint (`EMBED_URL`); vectors in pgvector (`kernel.text_vectors`)                                                                                                                                                                     |
| Tests              | Lean: ops-level tests against real Postgres; Workers code in the vitest Workers pool, no Postgres                                                                                                                                                                                 |
| Factory            | A Worker on open-compute: `AccountObject` (identity, personal teams, installations) and one `TeamObject` per team (SQLite, `drizzle-orm/durable-sqlite`), GitHub deliveries applied by Workflows, Hono router from `@nrvo/host`. Ops are homed in the object that owns their data |

## Layout

```
packages/kernel          the Workers platform's base (SQLite Durable Objects): the ops registry with ops
                      homed in objects (OpDef.home, scoped ids), a per-object op queue, the change
                      log and undo, scopes, the in-object realtime bus, surfaces including
                      'internal' (server-only) and systemActor. Imports no host, module or Worker
packages/host            the Workers web host: a thin router Worker, AccountObjectBase (identity,
                      sessions, tokens, OAuth) and ScopedObjectBase (one object per scope), routeOp
                      (role read per call), POST /mcp and POST /api/rpc/:op from the ops. Imports
                      only the kernel
packages/kernel-pg       the Postgres platform AutoLogger and Study run on until they move: what every module and app builds on: the ops registry (defineOp, executeOp,
                      Ctx, Actor), errors, ids, the change-log writer and undo registry, scope
                      kinds and requireScope, the realtime bus, the job queue, the embedding
                      client, the migration runner, object storage, and the kernel tables (users,
                      teams and membership, sign-in and OAuth tokens, changes, jobs, workers, text_vectors) in
                      the `kernel` schema.
                      Knows no app nouns; imports nothing from apps/*
packages/host-node       the Postgres platform's web host (AutoLogger, Study): sign-in, session cookies, personal access
                      tokens, the OAuth 2.1 server, POST /mcp (one tool per op), POST /api/rpc/:op,
                      WebSocket routing (@nrvo/host-node/ws), security headers, serving the built web app
packages/ui           browser code every app's web app shares: primitives, the theme
                      (@nrvo/ui/styles.css), patterns, the feed table, wiki and transcript views.
                      Apps plug in links and URLs through UiProvider; imports no app
packages/knowledge    module: wiki pages, revisions, links, uploads, citations, lint, the
                      knowledge graph (wiki.*, graph.*); `knowledge` schema
packages/transcripts  module: speech-to-text runs, time-anchored edits, the read model (turns,
                      spans), speakers, rules, imports (transcript.*); `transcripts` schema and the
                      TranscriptRun JSON Schema that apps/stt validates against
packages/media        module: recordings and waveform peaks, object key layout, yt-dlp and the
                      team YouTube sign-in, YouTube comments and hotspots, the compilation
                      builder; `media` schema. Registers no ops (the app owns them)
packages/documents    module: a space's allowlist, documents and dated snapshots, guarded
                      fetching, HTML/PDF extraction, feeds, quote anchors (documents.*, sources.*);
                      `documents` schema with its own migrations
apps/autologger/      AutoLogger: server, web, contract, Companion module, import helper, its
                      docs, compose.yaml and Dockerfile (apps/autologger/ARCHITECTURE.md)
apps/study/           Study: server and web (apps/study/CLAUDE.md, apps/study/docs/)
workers/factory/      Factory: a Worker on open-compute (Durable Objects, Workflows) and its web app (workers/factory/CLAUDE.md,
                      workers/factory/ARCHITECTURE.md)
workers/study/        Study on Workers: its own ops, MCP and OAuth so far, serving apps/study/web
                      (workers/study/CLAUDE.md, workers/study/ARCHITECTURE.md)
workers/markets/      Markets: a team's authored market graph, MCP and runs on the analysis service
                      (workers/markets/CLAUDE.md, workers/markets/ARCHITECTURE.md)
services/analysis/    the market analysis service: ingest, point-in-time store, runs, reads (Python, DuckDB; signed
                      HTTP from workers/markets; docs/developers/market-analysis-v1.md)
services/fetch/       the guarded document fetcher, extractor and feed reader Study's Workflows call
                      over signed HTTP (Node, Docker; services/fetch/CLAUDE.md)
apps/stt/             speech-to-text service (Python, GPU; own image and CI job); contract in
                      docs/developers/transcripts-v2.md
packages/skills/      the source of the Claude Code plugins (@nrvo/skills) and the builder that
                      generates plugins/ and the catalogue (packages/skills/CLAUDE.md)
plugins/              generated Claude Code plugins: autologger, study, nrvo-dev, agent-factory
                      (docs/developers/plugins.md)
```

Dependencies point one way: apps → modules → kernel. On Workers: Worker → `@nrvo/host` → `@nrvo/kernel`;
Workers never import each other, and nothing new imports `kernel-pg` or `host-node`. `packages/host-node` and `packages/ui` depend on
the kernel and module contracts only. Biome's `noRestrictedImports` rules in `biome.json` enforce
it: the kernel, host, ui and modules never import an app (its paths or its packages), apps never
import each other, and a module never imports another module (the app links them through their
hosts).

## The ops registry (the core idea)

Every capability is one **op**: a name, a description written for both humans and agents, a Zod
input schema, a kind (`read` / `write`), the surfaces it is exposed on, and a `run(ctx, input)`.

```ts
export const createEvent = defineOp({
  name: 'events.create',
  description: 'Log an event in a session …',
  kind: 'write',
  surfaces: ['web', 'mcp', 'companion'],
  input: CreateEventInput,
  async run(ctx, input) { … },
});
```

- **HTTP**: `POST /api/rpc/:name` with JSON input → `{ ok: true, data }` or
  `{ ok: false, error: { code, message } }`. An app's web client is a typed wrapper
  (`rpc('events.create', input)`).
- **MCP**: every op with `'mcp'` in `surfaces` becomes a tool (`events.create` → `events_create`),
  description and JSON Schema straight from the op. The descriptions are agent documentation:
  units, where ids come from, side effects.
- **WebSockets**: other surfaces (AutoLogger's `'companion'`) dispatch ops over an app's socket.
- `ctx` carries `actor` (`{ user, via, clientName, tokenId, device }`; `via` is `web`, `mcp`,
  `companion`, `worker` or `system`), `db` (the transaction),
  `record()` (change-log writer), `publish()` (realtime, flushed after commit) and `afterCommit()`
  (best-effort slow cleanup such as S3 deletes, run after commit, skipped on failure).
- Long-poll ops define `watch`: it starts listening on the realtime bus before the transaction,
  waits after commit (no DB connection held; ends early on client disconnect), then the op runs
  again in a new transaction.
- Errors: `AppError(code, message)`; codes `bad_request`, `unauthenticated`, `forbidden`,
  `not_found`, `conflict`, `unavailable`, `internal`. HTTP maps to 400/401/403/404/409/503/500.

There are no bespoke REST routes. The only non-op routes are auth, OAuth, the MCP transport, file
transfers, WebSockets, the stt service's signed job callbacks (`/hooks/stt/:jobId`: a service
webhook that only wakes the worker job polling that service job) and Factory's two GitHub routes
(`POST /hooks/github`: verify the signature, queue the delivery; `GET /github/setup`: finish an
installation claim).

## Authorization

Explicit inside `run`. The kernel's `requireScope(ctx, { kind, id }, level)` dispatches to scope
kinds the app registers with `registerScopeKind` (AutoLogger: `team`, `show`, `session`; Study:
`team`, `space`, `recording`), and apps wrap it in named helpers (`requireShow`, `requireSpace`).
Missing access answers `not_found`, so ids of things you can't see are not confirmed.

## Change log and undo

Writes to content call `ctx.record({ entity, id, before, after, … })` in the same transaction.
Each `kernel.changes` row stores the actor, surface (`via`), MCP client name, op name and
before/after JSON. Reverting restores `before` (or deletes when `before` is null) and is itself
recorded. The restore is the kernel's `revertChange`: each entity is registered with
`registerChangeEntity` (its table, plus hooks for special cases). An app exposes the log and undo
through its own `changes.*` ops and screens.

## Realtime

The bus has topics `scope:<kind>:<id>` and `user:<id>`. `ctx.publish` queues messages that are
delivered after commit, in-process and through Postgres `NOTIFY`, so writes made by the worker or
another instance reach this process's sockets. An app's sockets subscribe to the topics of the
scope they opened and forward messages unchanged; message types come from the app's contract.
Messages too big for `NOTIFY` are slimmed by the app's `useBusSlimmer` hook.

## Jobs

`kernel.jobs` with `claimJob` (`FOR UPDATE SKIP LOCKED`), retries and `run_after`. Each app runs a
worker process from the same codebase as its server, registers its job kinds, and may set the
queue order with `useClaimPolicy` and announce job changes with `useJobAnnouncer`.

## Schemas and migrations

The kernel and each module keep their tables in their own Postgres schema (`kernel`,
`knowledge`, `transcripts`, `media`, `documents`), and an app's own tables live beside them.
Foreign keys point down only: module tables may reference kernel tables, never the reverse;
scope ids in `changes` and `jobs` are plain ids, and the app deletes those rows with the scope.

Each Postgres app has **one migration set** generated by drizzle-kit from the kernel's, the
modules' and its own schema files (`apps/autologger/server/drizzle`, `apps/study/server/drizzle`),
and runs it with the kernel's migration runner under an advisory lock. A kernel or module schema
change therefore regenerates every app's migrations that include it. `packages/documents` owns its
own migrations. Generated migrations are never edited.

Factory (SQLite Durable Objects) has one migration set per kind of object
(`workers/factory/drizzle/account` and `drizzle/team`), and each object applies its set when it
starts. The sets include the host's identity tables and the kernel's change log (their schema
files are in Factory's drizzle config), so a host or kernel schema change regenerates every
Workers app's sets; objects made by the earlier DDL are upgraded by the host's
`migrateWithBaseline`.

## Modules and hosts

A module is a package with its schema, ops (or builders the app turns into ops), contract and
`CLAUDE.md`. It imports only `@nrvo/kernel-pg` and asks its **host** for everything else: which
sessions or recordings exist, who may read them, where files go, what to tell the realtime bus.
The app implements the host (AutoLogger: `apps/autologger/server/src/knowledge.ts`,
`transcripts.ts`, `media.ts`; Study: `apps/study/server/src/hosts.ts`, `recordings.ts`). Modules are
process-ready: everything crosses the boundary as plain functions and JSON, so a module can move to
its own service later without a redesign.

## How an app plugs in

1. **Types:** augment the kernel's `Register` (op inputs and outputs, db, bus messages) and
   `Names` (change entities, job kinds) with `declare module '@nrvo/kernel-pg'`
   (`apps/<app>/server/src/kernel.ts`).
2. **Runtime:** `configureKernel({ db, sqlClient, opInputs, … })` once the db client exists
   (`inputAliases` lets callers use the app's own name for a module's input field: Study's
   `spaceId` for `showId`), then `registerScopeKind`, `registerChangeEntity`, `useClaimPolicy`,
   `configureEmbeddings` and the module hosts.
3. **Ops:** define them with `defineOp` and register them in a fixed order (the MCP tool order).
4. **Host:** `configureHost` (app name, public URL, sign-in), `configureMcp` (server name,
   instructions, prompts), then mount the auth, OAuth, MCP and RPC routes, the app's sockets with
   `registerWs`, and `serveWebApp` for the built web app.
5. **Web:** a Vite app on `@nrvo/ui` with the app's `UiProvider` adapter.
6. **Repo:** the app lives in one folder `apps/<name>/` with its `CLAUDE.md`, README, docs,
   migrations and deploy files. `docs/developers/new-app.md` lists every touchpoint.

## Deliberately not in the platform

In-app LLM calls, AI SDK / Agent SDK, per-user provider keys, AI chat, RLS policies, sandboxed
agent code. Anything an AI does, it does as an MCP client through the ops.
