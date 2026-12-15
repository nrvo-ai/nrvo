---
name: start-here
description: Guided first tour of the Nrvo repo for a new contributor — the platform (kernel, host, modules), the apps (AutoLogger, Study, stt), the ops registry traced end to end through AutoLogger, the dev stack, and a test run — plus picking a starter task. Use when someone is new to Nrvo or AutoLogger, asks "where do I start", "how is this laid out", or "what can I work on". Not for the steps of making a change (use nrvo-dev:task) or just starting the servers (use nrvo-dev:stack).
argument-hint: "[tour|tasks]"
---

# Start here

If the user asks what they could work on (or passes `tasks`), read `first-tasks.md` in this
skill's folder and follow it instead of the tour.

Otherwise walk them through the tour one step at a time: show real code, and check they are with
you before moving on. Work in their Nrvo checkout (the root has `ARCHITECTURE.md`,
`packages/kernel-pg` and `apps/autologger`). If they have none, ask where it is or clone it:
`git clone https://github.com/nrvo-ai/nrvo.git`.

## 1. The platform

Read the root `README.md` and `ARCHITECTURE.md`, then explain: Nrvo is a kernel for building
agent-native apps. Each app defines its capabilities as ops in one registry, served over HTTP RPC,
MCP and sockets, with auth, undoable change logs and realtime built in. **No app calls an LLM** —
AI happens only through external agents over MCP, and every agent write is attributed and
undoable.

## 2. The map

| Path                                                      | Role                                                                                                                                                                             |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/kernel-pg`                                      | Ops registry, Ctx, errors, change log + undo, scopes, realtime bus, jobs. Knows no app nouns                                                                                     |
| `packages/host-node`                                      | The web host every app serves: sign-in, tokens, OAuth, MCP, `POST /api/rpc/:op`                                                                                                  |
| `packages/knowledge`, `transcripts`, `media`, `documents` | Modules: own tables and ops; reach an app's data only through that app's host file                                                                                               |
| `packages/ui`                                             | Design system and views shared by the apps' web front ends                                                                                                                       |
| `apps/autologger`                                         | AutoLogger, the main app: `contract` (Zod schemas, the API definition), `server`, `web`, `companion`, `importer`, its own docs, `compose.yaml`, `Dockerfile`                     |
| `apps/study`                                              | Study, the research-wiki app (server + web)                                                                                                                                      |
| `apps/stt`                                                | Python speech-to-text service the apps share                                                                                                                                     |
| `packages/skills/`, `plugins/`                            | Claude Code plugins: `autologger` and `study` for app users, `nrvo-dev` for contributors, `agent-factory` for Factory's agents; edit `packages/skills/`, `plugins/` is generated |
| `docs/developers/`                                        | Platform docs (contributing, plugins, modules, transcripts); app docs live in `apps/<name>/docs`                                                                                 |

Point at `docs/developers/platform-modules.md` for why the kernel and modules are split.

## 3. AutoLogger, the main app

Read `apps/autologger/README.md` and the first section of `apps/autologger/ARCHITECTURE.md`, then
explain: operators log events against running timecode, audio is transcribed (Deepgram, or the
self-hosted `apps/stt`), and agents' writes are undoable from the session's Agents tab. In
`apps/autologger/server`: `src/ops` (one file per domain), `src/core/authz.ts`,
`src/db/schema.ts`, the module hosts (`src/knowledge.ts`, `transcripts.ts`, `media.ts`) and the
worker. The React SPA is `apps/autologger/web` (design notes in `apps/autologger/web/DESIGN.md`).

## 4. Follow one op end to end

Trace AutoLogger's `events.create`:

1. `apps/autologger/contract/src/ops.ts` — its input schema in `opInputs`.
2. `apps/autologger/server/src/ops/events.ts` — `defineOp`: `requireSession` first, `insertEvent` (records
   the change with `ctx.record`), `publishEvents` (`ctx.publish`, delivered after commit).
3. `packages/host-node/src/rpc.ts` — `POST /api/rpc/:op`, mounted in `apps/autologger/server/src/http/app.ts`.
4. `packages/host-node/src/mcp.ts` + `apps/autologger/server/src/mcp/server.ts` — the same op as the
   `events_create` MCP tool; description and JSON Schema come from the op.
5. `apps/autologger/web/src/api/rpc.ts` (typed `rpc()`) and `apps/autologger/web/src/api/live.ts` (session socket).

Name the rules from `CLAUDE.md` and `apps/autologger/CLAUDE.md` as they appear: authorize inside the
op, record writes for undo, publish after commit, descriptions written for agents, erasable
TypeScript only.

## 5. Run it

Start AutoLogger with the `nrvo-dev:stack` skill: `up` in a worktree (a private stack on fixture
data), or `main start` for the contributor's own servers. Sign in with the dev login that skill
prints. Do not repeat its commands here.

## 6. Prove it works

Run the tests the area's `CLAUDE.md` names: for AutoLogger `npm run typecheck` and
`npm test -w @autologger/server` (it needs a Postgres test database; `apps/autologger/CLAUDE.md`
says which, and the `stack` result gives a `test_database_url` in a worktree).

Done when both pass. If one fails on a clean `main`, file it with `nrvo-dev:file-issue`.

## 7. Next

Offer a starter task (`first-tasks.md`), and point at `nrvo-dev:task` for the
workflow from idea to PR. Questions about one area (the kernel, a module, the web apps, stt, the
plugins) are answered by that folder's `CLAUDE.md` and `recipes/`: point at it, don't summarise
it here.
