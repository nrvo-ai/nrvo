# Anatomy of an app

File by file, what an app's server and web need, with the Study file to copy from. Read the Study
file before writing yours: these notes say what to keep and what to change, not the whole file.

## Platform or app? Where code belongs

Only code that names the app's nouns or makes the app's decisions lives in `apps/<name>/`.
Everything else is platform code and lives in `packages/`:

| Code that…                                                                                                      | Lives in                                                                       |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| identity, teams, tokens, scopes, ops registry, change log and undo, jobs, bus, ids, errors, storage, embeddings | `packages/kernel-pg`                                                           |
| sign-in, OAuth, cookies, MCP transport, RPC mounting, actor resolution                                          | `packages/host-node`                                                           |
| wiki, documents, recordings/media, transcripts                                                                  | the module package (`packages/knowledge`, `documents`, `media`, `transcripts`) |
| design system, theme, shared views (wiki, transcript, feed), `UiProvider`                                       | `packages/ui`                                                                  |
| ops every app needs in the same shape (account, tokens, change list, jobs list)                                 | a package (kernel or host), registered by each app                             |
| the app's nouns (show/session, space/source…), its scopes, hosts, ops, screens, MCP instructions, seed          | `apps/<name>/`                                                                 |

Test: if a second app would copy the file and change nothing but names, it is platform code.
Move it to a package **in its own commit**, keep every app's behaviour identical (diff the op
catalog and run every app's suite), and give the package a fake-host test rather than reaching
into an app. A package never imports `apps/*`; Biome enforces it (see [touchpoints.md](touchpoints.md)).

## server/ (`@nrvo/<name>-server`)

| File                                                            | Role                                                                                                                                                                                                                                                      | Copy from (Study)                |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `package.json`                                                  | scripts `dev`, `dev:worker`, `start`, `worker`, `db:generate`, `db:migrate`, `seed`, `typecheck`, `test`; `--env-file-if-exists=../../../.env.<name>`; `exports` only the subpaths the web app imports (Study: `./contract`, `./kinds`, `./exportTarget`) | `apps/study/server/package.json` |
| `tsconfig.json`                                                 | extends `../../../tsconfig.base.json`                                                                                                                                                                                                                     | same                             |
| `vitest.config.ts`                                              | own sibling test database `<TEST_DATABASE_URL>_<name>`; env switched off (dev login, S3, GitHub)                                                                                                                                                          | same                             |
| `drizzle.config.ts`                                             | schema files of the kernel, each mounted module (not documents: it migrates itself) and the app; `out: ./drizzle`                                                                                                                                         | same                             |
| `src/env.ts`                                                    | every env var with defaults, `isProd`, `storageConfigured`; `<NAME>_` prefix for app-only vars                                                                                                                                                            | same                             |
| `src/schema.ts`                                                 | the app's tables in its own `pgSchema('<name>')`; re-exports kernel tables it queries                                                                                                                                                                     | same                             |
| `src/contract.ts`                                               | Zod op inputs (`<name>OpInputs`), output types, compact outputs; web-safe (no server imports)                                                                                                                                                             | same                             |
| `src/kernel.ts`                                                 | `declare module '@nrvo/kernel-pg'` (Register, Names), `JOB_KINDS`, `ChangeEntity`, bus message type, `setupKernel` (`configureKernel`, job announcer, embeddings, storage)                                                                                | same                             |
| `src/db.ts`                                                     | postgres client with `search_path` naming every schema; drizzle with all schemas; calls `setupKernel`                                                                                                                                                     | same                             |
| `src/scopes.ts`                                                 | `registerScopeKind` per container (team → the app's container), `require<Container>` helpers                                                                                                                                                              | same                             |
| `src/hosts.ts` (+ per-module host files)                        | `configure<Module>` for each mounted module: the host functions that map module ids onto app rows, the module's config (page kinds, sections)                                                                                                             | `hosts.ts`, `recordings.ts`      |
| `src/ops/*.ts`, `ops/index.ts`                                  | the app's ops (`defineOp`); `index.ts` imports db → hosts → app ops → module ops (that order is the MCP tool order) and registers change entities                                                                                                         | `ops/`                           |
| `src/mcp.ts`                                                    | `configureMcp({ name, title, instructions, prompts, opInputs, destructive })`; instructions are agent documentation                                                                                                                                       | same                             |
| `src/app.ts`                                                    | `configureHost` (public URL, dev login, cookie prefix, OAuth scope, `onUserCreated`); Hono app with auth, OAuth, MCP, RPC, `/healthz`, `/api/capabilities`, static web                                                                                    | same                             |
| `src/main.ts`, `src/worker.ts`, `src/migrate.ts`, `src/seed.ts` | API entry (migrate → ops → listen); worker (claim jobs by kind, recover stuck); migrations with an app-unique advisory lock key; idempotent seed                                                                                                          | same                             |
| `drizzle/`                                                      | generated — never edited by hand                                                                                                                                                                                                                          | —                                |
| `src/*.test.ts`                                                 | op-level tests against real Postgres through the registry, lean                                                                                                                                                                                           | `study.test.ts`                  |

## web/ (`@nrvo/<name>-web`)

| File                                                           | Role                                                                                                       | Copy from (Study) |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------- |
| `package.json`, `tsconfig.json`, `index.html`                  | Vite + React 19 + TanStack Query + wouter; depends on `@nrvo/ui` and the server package (for the contract) | `apps/study/web/` |
| `vite.config.ts`                                               | own dev port; proxy `/api`, `/auth`, `/oauth/*`, `/.well-known`, `/mcp` to `<NAME>_API_URL`                | same              |
| `src/styles.css`                                               | `@import "@nrvo/ui/styles.css"; @source "./";` and the app's `--si-accent`                                 | same              |
| `src/adapter.ts`                                               | the `UiAdapter`: Link, page/session/citation hrefs, kind labels                                            | same              |
| `src/api.ts`                                                   | typed `rpc()`, query keys, `useOp`/`useWrite` hooks over the app's contract                                | same              |
| `src/App.tsx`, `src/main.tsx`, `src/parts.tsx`, `src/screens/` | `UiRoot`, sign-in gate, shell (full-height column, scrolling content region), routes                       | same              |

## Elsewhere for the app

- `apps/<name>/CLAUDE.md` — layout, rules (what agents may never do, vocabulary), testing. Model:
  `apps/study/CLAUDE.md`.
- `compose.<name>.yaml` + `.env.<name>` (never committed; documented in `apps/<name>/docs/<name>.md`).
- A plugin for its users (`plugins/<name>`) when it has an agent workflow: `plugins/CLAUDE.md`.
