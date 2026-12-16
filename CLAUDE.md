# Nrvo — working notes for agents

Nrvo is a kernel for building agent-native apps; this monorepo holds the platform and the apps
built on it. Read ARCHITECTURE.md first. Shared code is in `packages/` (`@nrvo/*`: `kernel` and `host` for Workers on open-compute,
`kernel-pg` and `host-node` (the Postgres platform AutoLogger and Study run on until they move),
ui, the knowledge, transcripts, media and documents modules, and `skills`, the source of the
Claude Code plugins in `plugins/`, which are generated from it). Each app lives in one folder
with its own `CLAUDE.md`: AutoLogger in `apps/autologger/`, Study in `apps/study/` (moving to
`workers/study/`, which runs its ported parts on Workers), Factory in `workers/factory/`, Markets in `workers/markets/` (with the Python analysis service in `services/analysis/`), the stt service in `apps/stt/`. Read the `CLAUDE.md` of the app or package you change. The rules that keep
this codebase clean:

- **New behaviour is an op in the registry.** Define it (`defineOp`) in the app's or module's ops
  with its input schema and output type in that app's or module's contract (AutoLogger:
  `apps/autologger/server/src/ops/<domain>.ts` and `apps/autologger/contract/src/ops.ts`;
  Factory: `workers/factory/src/ops/` and `src/contract.ts`). Prefer a few well-designed ops an
  agent can reason about over many narrow ones. Do not add bespoke REST routes; HTTP RPC, MCP and
  sockets all dispatch through the registry. The only non-op routes are auth, OAuth, MCP
  transport, file transfers (exports, wiki body uploads), WebSockets, the stt service's signed
  job callbacks (`/hooks/stt/:jobId`, handled by the transcripts module) and Factory's
  `POST /hooks/github` and `GET /github/setup`.
- **Authorize inside the op** with the app's wrappers over the kernel's `requireScope`
  (AutoLogger: `requireShow` / `requireSession` / `requireTeamRole`; Study: `requireSpace`; Factory: `requireTeam`, `requireCard`; Markets: `requireDesk`).
  Missing access answers `not_found`.
- **Workers platform:** `packages/kernel` and `packages/host` serve Factory (`workers/factory`),
  Study's ported parts (`workers/study`) and Markets (`workers/markets`), and the apps that move
  next. Kernel imports no host, module or Worker; host imports only the kernel; Workers
  never import each other; nothing new imports `kernel-pg` or `host-node` (lint enforces it). Read
  `packages/kernel/CLAUDE.md` and `packages/host/CLAUDE.md` before changing them.
- **`packages/kernel-pg` knows no app nouns** (no show, session, space, wiki) and imports nothing from
  `apps/*` (lint enforces it). Apps plug in through `apps/<app>/server/src/kernel.ts` and the
  kernel's `register*` / `use*` / `configure*` hooks. See `packages/kernel-pg/CLAUDE.md` before
  changing it.
- **Record content writes** (`ctx.record`) with before/after snapshots so the change can be
  undone, and **publish** realtime messages with `ctx.publish` (delivered after commit).
- **Op descriptions are agent documentation.** Write them for an LLM reading the MCP tool list:
  units, id sources, side effects. MCP tool names and descriptions are a public API (plugins
  depend on them).
- **Apps never call an LLM.** AI features are MCP tools used by external agents.
- Server code runs on Node type stripping: erasable TypeScript only (no enums, namespaces or
  parameter properties) and relative imports end in `.ts`.
- **Schema changes:** edit the schema file of whoever owns the table (kernel:
  `packages/kernel-pg/src/schema.ts`; wiki: `packages/knowledge/src/schema.ts`; transcripts:
  `packages/transcripts/src/schema.ts`; recordings, comments, compilations:
  `packages/media/src/schema.ts`; an app's own: its `server/src/db/schema.ts` or
  `server/src/schema.ts`), then regenerate the migrations of every app that includes it
  (`npx drizzle-kit generate` in `apps/autologger/server`; `npm run db:generate -w
  @nrvo/study-server`). `packages/documents` owns its own migrations. Never edit generated
  migrations.
- **Modules** (`packages/knowledge`, `packages/transcripts`, `packages/media`,
  `packages/documents`) have their own `CLAUDE.md`: read it before changing one. A module imports
  only `@nrvo/kernel-pg` and reaches an app's data through the host the app implements (AutoLogger:
  `apps/autologger/server/src/knowledge.ts`, `transcripts.ts`, `media.ts`; Study:
  `apps/study/server/src/hosts.ts`, `recordings.ts`), never its tables. Object storage is
  `@nrvo/kernel-pg/storage`.
- **Apps never import each other.** Code two apps need moves into a package (the kernel,
  `@nrvo/host-node`, `@nrvo/ui` or a module) in its own commit, with every app's op catalog unchanged
  and every app's suite passing.
- **Web UI** shared by the apps lives in `packages/ui` (design system, theme, feed, wiki and
  transcript views; read its `CLAUDE.md`). It never imports `apps/*`: links and URLs come from
  the app through `UiProvider`. A change there ships to every app, so keep each app's screens
  identical unless the change is meant for them.
- Tests: ops-level tests against real Postgres, next to the code they test (AutoLogger's in
  `apps/autologger/server/src/test`). Workers code (`kernel`, `host`, `workers/factory`, `workers/study`, `workers/markets`) is tested
  in the Workers pool of vitest and needs no Postgres. Keep them lean.
- `apps/stt` is the Python speech-to-text service (its own `CLAUDE.md`, pyproject and CI job;
  not an npm workspace). Apps talk to it only through the contract in
  `docs/developers/transcripts-v2.md`; a contract change updates both sides in one PR.
- `services/fetch` is the Node service (a Docker image) that fetches, extracts and reads feeds
  for Study's documents on Workers (its own `CLAUDE.md`). Workers call it only through signed
  HTTP and the contract in `packages/documents/src/service/`.
- `services/analysis` is the Python market analysis service (DuckDB; its own `CLAUDE.md`, pyproject and CI
  job; not an npm workspace): it downloads market data itself and archives every download. `workers/markets` and
  its operator's CLI call it, through signed HTTP and the contract in
  `docs/developers/market-analysis-v1.md`; a contract change updates both sides in one commit.
- Docs live with what they describe: platform and contributor docs in `docs/developers/`, an
  app's docs in `apps/<app>/docs/` (AutoLogger's are served at `/docs`). Keep README,
  ARCHITECTURE and CLAUDE.md files true when you change what they describe.

Recipes and skills:

- New op: [docs/developers/recipes/add-op.md](docs/developers/recipes/add-op.md).
- New table, column or backfill: [docs/developers/recipes/schema-change.md](docs/developers/recipes/schema-change.md).
- Plugins, evals and releases: [packages/skills/CLAUDE.md](packages/skills/CLAUDE.md) (edit
  `packages/skills/`, then `npm run build -w @nrvo/skills`; never `plugins/` by hand); a new app: [docs/developers/new-app.md](docs/developers/new-app.md).
- The `nrvo-dev:task` skill plans, builds and reviews a change through parallel feature leads that end in draft PRs.
- The `nrvo-dev:stack` skill starts a worktree's own dev stack on fixture data (or your main one).
