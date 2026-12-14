# New app

For a new product on the platform (a variant like Study). A feature inside an existing app: the
app's `CLAUDE.md`, [recipes/add-op.md](recipes/add-op.md) and
[recipes/web-feature.md](recipes/web-feature.md). A new shared module: `packages/kernel-pg/CLAUDE.md`
and the module `CLAUDE.md` files. Running an app locally: the `nrvo-dev:stack` skill.

**New apps start on Workers.** Build on `@nrvo/kernel` and `@nrvo/host` in `workers/<name>/`
(a Worker with SQLite Durable Objects and Workflows, deployed with `ocd cf deploy`), copying
`workers/factory` and reading its `CLAUDE.md`, `packages/kernel/CLAUDE.md` and
`packages/host/CLAUDE.md`. The rest of this guide describes the Postgres layout
(`apps/<name>/server`, `kernel-pg`, `host-node`) that AutoLogger and Study still use until they
move; nothing new imports `@nrvo/kernel-pg` or `@nrvo/host-node`.

An **app** (a variant) is one product on the platform: its own domain words, database, users,
web UI, MCP endpoint and Claude plugin, built from shared code it never forks. Everything one app
owns lives in **one folder**, `apps/<name>/`:

```
apps/<name>/
  CLAUDE.md          working notes for agents: layout, rules, testing (read by every session)
  README.md          what the app is, how to run and deploy it
  ARCHITECTURE.md    the app's product decisions, ops domains, what it deliberately leaves out
  docs/              the app's user, agent and developer guides
  compose.yaml       (when it deploys) production stack, run from the repo root
  Dockerfile         (when it deploys) the app's image
  server/            @nrvo/<name>-server — API + worker + migrations + seed (Node type stripping)
  web/               @nrvo/<name>-web — Vite + React on @nrvo/ui with the app's adapter
  contract/          (optional) op inputs/outputs as a package, when clients besides web import them
  <client>/          (optional) app-only clients: a Companion module, an import helper, a CLI
```

Shared code stays in `packages/` (kernel, host, ui, the modules) and must not learn the app's nouns;
`apps/stt` is a shared service. Study (`apps/study`) is the reference app for server and web: copy
from it, not from memory. AutoLogger (`apps/autologger`) is the reference for the app's own README,
ARCHITECTURE, docs, compose file and Dockerfile. Read `docs/developers/platform-modules.md` and
`apps/study/CLAUDE.md` first.

## 1. Decide, then write the brief

Write these down (in the PR description or `apps/<name>/docs/<name>.md`) before any code. Ask the
user for the ones you can't infer; don't invent product decisions.

- **Name**: folder `apps/<name>`, packages `@nrvo/<name>-server` / `-web`, MCP server name,
  Postgres schema name, cookie prefix (`<name>_`; never shared with another app on localhost),
  OAuth scope, ports (next free: API 87xx, Vite 518x, Postgres 543x9, S3 90x0).
- **Nouns and tenancy**: the container users work in (show, space, course…), who may read, write
  and manage it, and how it maps onto kernel teams (Study: a hidden personal team per user).
- **Modules**: which of knowledge, documents, media, transcripts it mounts, and what fills their
  hosts (what a "session" id means to transcripts; which wiki page kinds and sections).
- **Human-only decisions**: which writes agents may never make (`surfaces` without `mcp`).
- **Ops**: the app's own ops, named `noun.verb`, and which module ops it re-exposes.
- **Agent workflow**: the skill(s) its users will run, and whether it needs its own plugin.

## 2. Server — `apps/<name>/server`

Build it file by file from [new-app/anatomy.md](new-app/anatomy.md), in this order: `env.ts` → `schema.ts`
(own `pgSchema`) → `contract.ts` → `kernel.ts` (Register/Names augmentation, `configureKernel`,
job kinds) → `db.ts` (search_path lists every schema) → `scopes.ts` → module hosts → `ops/` →
`mcp.ts` (name, instructions written for an agent, prompts) → `app.ts` → `main.ts` / `worker.ts` /
`migrate.ts` / `seed.ts`. Then `drizzle.config.ts` listing the kernel's and mounted modules'
schema files plus the app's, and `npm run db:generate -w @nrvo/<name>-server` (never edit
generated SQL). Rules that bite: erasable TypeScript only, relative imports end in `.ts`, never
import another app (`apps/*` or its packages), authorize every op inside the op, record writes,
missing access answers `not_found`.

## 3. Web — `apps/<name>/web`

Copy Study's `web/` skeleton (see new-app/anatomy.md): `vite.config.ts` (own port, proxy to the app's
API), `styles.css` (imports `@nrvo/ui/styles.css`, sets the app's accent), the
`UiAdapter` in `adapter.ts` (links and URLs come from the app, never from `packages/ui`), a typed
`api.ts` over the app's contract, `App.tsx` with sign-in, the app shell and routes. The shared
theme locks `html`/`body` to the viewport: give the shell a full-height column whose content
region scrolls (`min-h-0 flex-1 overflow-y-auto`), or long pages are cut off. Use the
`docs/developers/recipes/web-feature.md` recipe for screens and the `ui-designer` agent for a design pass.

## 4. Wire it into the repo

Every place outside the app folder that names an app is listed in
[new-app/touchpoints.md](new-app/touchpoints.md): workspaces, Biome import rules, compose file and env example,
Dockerfile, CI, `.gitignore`, the root README's apps table and the root ARCHITECTURE's layout,
the docs site, plugin skills and the marketplace. Go
through all of it; then `git grep` for a sibling app's name to catch what the list missed, and add what you found to new-app/touchpoints.md.

## 5. Verify — every box, with output

- [ ] `npm install` at the root links the new workspaces; `npm run typecheck`; `npx biome check .`
- [ ] Server tests: `npm test -w @nrvo/<name>-server` (own sibling test database, like
      Study's `vitest.config.ts`); `npm test -w @autologger/server`, `npm test -w @nrvo/study-server`
      and every package suite the new app's wiring touched still pass.
- [ ] `npm run build -w @nrvo/<name>-web` (and every other web app that shares packages/ui).
- [ ] The dev stack boots from a clean checkout following the docs exactly: migrate, seed, API,
      worker, Vite; dev sign-in works; `/healthz` answers; MCP `tools/list` shows the app's tools
      under its server name (curl `POST /mcp` with a personal access token).
- [ ] A browser pass over sign-in and the main screens at desktop and phone width, scrolling a
      long page (the `qa` agent or `agent-browser`).
- [ ] Docker: `docker build` of every target that changed; compose files still `config` cleanly.
- [ ] CI workflow paths updated; `claude plugin validate --strict` if a plugin changed.

Stop when every box is ticked or you hit something only the user can decide; don't paper over a
failing check.

## 6. Report and hand off

Summarise the decisions (§1), what was created, each check with its result, and what is left.
File deferred work with `nrvo-dev:file-issue`. Update `docs/developers/platform-modules.md`
(module map) and record anything this guide got wrong or missed in its own files.
