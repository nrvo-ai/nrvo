# apps/autologger — working notes for agents

AutoLogger is the main app on Nrvo: live productions log timecoded events against a running
clock, audio is transcribed, and agents build topics, dashboards and a show wiki over MCP.
Everything AutoLogger owns lives in this folder; shared code is in `packages/` (`@nrvo/kernel-pg`,
host, ui and the knowledge, transcripts and media modules). Design: this folder's
`ARCHITECTURE.md` (the product) and the root `ARCHITECTURE.md` (the platform); the repo-wide rules
are in the root `CLAUDE.md`.

## Layout

```
server/     @autologger/server — API, WebSockets, MCP, worker, migrations (Node type stripping)
  src/kernel.ts      Register/Names augmentation, configureKernel, job kinds
  src/core/authz.ts  team / show / session scope kinds (requireTeamRole, requireShow, requireSession)
  src/knowledge.ts, src/transcripts.ts, src/media.ts   the module hosts
  src/ops/           AutoLogger's ops; index.ts fixes the order (= the MCP tool order)
  src/mcp/           configureMcp: server instructions and prompts
  src/worker/        job handlers, media sweep, orphans, embeddings, nightly re-runs
  drizzle/           AutoLogger's migrations (kernel + knowledge + transcripts + media + app)
web/        @autologger/web — Vite + React on @nrvo/ui with AutoLogger's adapter; /docs (own CLAUDE.md)
            is built from docs/ here plus the repo's docs/ (contributing, plugins)
contract/   @autologger/contract — op inputs and outputs, entities, dashboard spec, WebSocket
            messages, timecode math; re-exports the module contracts (web, server, companion)
companion/  companion-module-autologger — the Bitfocus Companion module (/ws/companion; own CLAUDE.md)
importer/   @autologger/importer — autologger-import.mjs, the local import helper the server
            serves at /api/importer/autologger-import.mjs
docs/       the docs site at /docs: index.md, guide/ (users), agents/ (MCP and plugins),
            developers/ (architecture, self-hosting, MCP server, Companion, import helper,
            knowledge graph, retrieval eval); ui-inventory.md (unpublished: every screen and
            its states)
compose.yaml, Dockerfile, deploy/Caddyfile   production deploy on one host (README.md)
```

## Rules

- **Never import `apps/study` or Study's packages** (`@nrvo/study-server`,
  `@nrvo/study-web`). Biome enforces it. Code both variants need moves into a package (the
  kernel, `@nrvo/host-node`, `@nrvo/ui` or a module) in its own commit, with every app's op
  catalog unchanged (diff `listOps`) and every app's suite passing.
- **Ops:** one file per domain in `server/src/ops/<domain>.ts`, input schema and output type in
  `contract/src/ops.ts`, registered in `server/src/ops/index.ts` (whose order is the MCP tool
  order). Authorize with `requireShow` / `requireSession` / `requireTeamRole`
  (`server/src/core/authz.ts`). Change log, realtime and type stripping: the root `CLAUDE.md`. MCP
  tool names and descriptions are a public API (the `autologger` plugin depends on them).
- Schema: edit `server/src/db/schema.ts` (or the kernel's or a module's schema), then
  `npx drizzle-kit generate` in `apps/autologger/server`; a kernel or module schema change also needs
  `npm run db:generate -w @nrvo/study-server`. Never edit generated migrations.
- Read [../../docs/developers/recipes/add-op.md](../../docs/developers/recipes/add-op.md) when you
  add or change an op and [../../docs/developers/recipes/schema-change.md](../../docs/developers/recipes/schema-change.md)
  for a table or column.
- Read [server/recipes/mcp-smoke.md](server/recipes/mcp-smoke.md) when you change an MCP-exposed
  op or agent sign-in and want to see it the way an agent does, on a running worktree stack.

## Testing

`npm test -w @autologger/server`: ops tests against real Postgres (`TEST_DATABASE_URL`, default
`autologger_test` on :54329; use your own database; in a worktree take `test_database_url` from the `stack up` JSON). Web: `npm test -w @autologger/web` and
`npm run build -w @autologger/web`. Companion and importer: `npm test -w companion-module-autologger`,
`npm test -w @autologger/importer`.
