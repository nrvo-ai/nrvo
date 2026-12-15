# Nrvo

[![CI](https://github.com/nrvo-ai/nrvo/actions/workflows/ci.yml/badge.svg)](https://github.com/nrvo-ai/nrvo/actions/workflows/ci.yml)

Nrvo is a kernel for building agent-native apps: one op registry served over HTTP RPC, MCP and
sockets, with auth, undoable change logs and realtime built in. Apps such as AutoLogger and Study
are built on it.

An app on Nrvo defines each capability once, as an **op** (a name, a description written for
agents, a Zod input schema and a `run`). The web app calls it over RPC, AI agents (Claude Code,
claude.ai, any MCP client) call it as an MCP tool acting as the user who signed them in, and
hardware or other clients can call it over a socket. Every write is recorded with before/after
snapshots, so whatever an agent changed can be undone. **Apps never call an LLM**: AI work is done
by external agents through MCP.

See [ARCHITECTURE.md](ARCHITECTURE.md) for how the kernel, the modules and an app fit together.

## Apps

| App                            | What                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [AutoLogger](apps/autologger/) | Session logging for live productions: operators log timecoded events, audio is transcribed, agents build topics, dashboards and a show wiki. Its docs are served by the app at `/docs`.                                                                                                                                                    |
| [Factory](workers/factory/)    | A board for an agent factory, a Worker on open-compute (Durable Objects, Workflows): GitHub issues and PRs become cards, comments reach the right agent, and agents act on GitHub as a bot. A web board and an MCP surface for orchestrators and leads; only trusted people's text reaches agents, and leads work only on protected repos. |
| [Study](apps/study/)           | Research wikis from trusted documents and recordings; approved practices ship as Claude Code skills and agents.                                                                                                                                                                                                                            |
| [Markets](workers/markets/)    | A team's authored market graph (exposures, labels, notes) with undo, MCP for agents and runs on the analysis service. A Worker on open-compute; no web app yet.                                                                                                                                                                            |
| [stt](apps/stt/)               | Self-hosted speech-to-text service (Python, GPU) the apps' transcripts module can use instead of Deepgram.                                                                                                                                                                                                                                 |

## Platform

| Package                                      | What                                                                                                                                                                                                                       |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@nrvo/kernel`](packages/kernel/)           | The ops registry for Workers and SQLite Durable Objects: ops homed in objects, scoped ids, change log and undo, scopes, the realtime bus                                                                                   |
| [`@nrvo/host`](packages/host/)               | The web host for Workers: a thin router, account and scope objects, sign-in, tokens, OAuth 2.1 for agents, MCP and RPC generated from the ops                                                                              |
| [`@nrvo/kernel-pg`](packages/kernel-pg/)     | The Postgres platform AutoLogger and Study run on until they move: the ops registry, actors, errors, ids, change log and undo, scopes and authorization hooks, the realtime bus, the job queue, migrations, object storage |
| [`@nrvo/host-node`](packages/host-node/)     | The Postgres platform's web host (AutoLogger and Study, until they move): sign-in, tokens, OAuth 2.1 for agents, the MCP endpoint and RPC route generated from the ops, WebSocket routing                                  |
| [`@nrvo/ui`](packages/ui/)                   | Browser code the apps' web apps share: the design system and theme, dialogs and toasts, the feed table, wiki and transcript views                                                                                          |
| [`@nrvo/knowledge`](packages/knowledge/)     | Module: wiki pages, revisions, links, citations, lint and the knowledge graph                                                                                                                                              |
| [`@nrvo/transcripts`](packages/transcripts/) | Module: speech-to-text runs, time-anchored edits, speakers, the transcript read model                                                                                                                                      |
| [`@nrvo/media`](packages/media/)             | Module: recordings, waveforms, YouTube import and comments, video compilations                                                                                                                                             |
| [`@nrvo/documents`](packages/documents/)     | Module: allowlisted documents and feeds, snapshots, extraction and quote anchors (Study)                                                                                                                                   |

A module (on the Postgres platform) owns its tables (its own Postgres schema), its ops and its contract, imports only the
kernel, and reaches an app's data only through the host interface the app implements.

## Quick start (development)

```bash
git clone https://github.com/nrvo-ai/nrvo.git && cd nrvo
docker compose -f compose.dev.yaml up -d   # Postgres :54329, S3 (SeaweedFS) :9000
cp .env.example .env                       # AutoLogger's dev settings; DEV_LOGIN=1 lets you sign in with any email
npm install
npm run db:migrate
npm run dev:server                         # AutoLogger's API on :18081 (migrates on boot)
npm run dev:web                            # AutoLogger's web app on :5173, proxies /api and /ws
```

Open http://localhost:5173 and sign in. More, including the worker:
[AutoLogger's README](apps/autologger/README.md). Study runs beside it:
[apps/study/docs/study.md](apps/study/docs/study.md). Factory is a Worker on open-compute:
[workers/factory/README.md](workers/factory/README.md).

## Tests

```bash
docker exec <postgres> createdb -U autologger autologger_test   # once
npm test                                                         # every workspace
npm run typecheck && npm run lint
```

Ops tests run against a real Postgres (`TEST_DATABASE_URL`, default `autologger_test` on :54329;
the module tests use it too, and Study's and Factory's create a sibling `<name>_study` / `<name>_factory` database).

## Claude Code plugins

This repository is a plugin marketplace ([`plugins/`](plugins/), generated from
[`packages/skills/`](packages/skills/)):

```bash
claude plugin marketplace add nrvo-ai/nrvo
claude plugin install autologger@nrvo   # use AutoLogger from Claude: imports, transcripts, topics, wiki, clips
claude plugin install study@nrvo        # run a Study research wiki
claude plugin install nrvo-dev@nrvo     # build Nrvo and its apps (optional: add pbakaus/impeccable too, for the UI agents)
claude plugin install agent-factory@nrvo   # run Factory's orchestrator and lead agents
```

Details: [docs/developers/plugins.md](docs/developers/plugins.md).

## Contributing

Read [CLAUDE.md](CLAUDE.md) and [ARCHITECTURE.md](ARCHITECTURE.md) first, then the `CLAUDE.md` of
the app or package you are changing. With Claude Code, install `nrvo-dev` (this repo's
`.claude/settings.json` offers it) and run `/nrvo-dev:start-here`. The workflow is in
[docs/developers/contributing.md](docs/developers/contributing.md). Pull requests run lint,
typecheck, tests against Postgres, the web and Companion builds, the plugin checks and the stt
checks in CI.

## Repository

| Path                 | What                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------- |
| `packages/`          | The kernel, host, shared UI and the modules (`@nrvo/*`)                                 |
| `apps/autologger/`   | AutoLogger: server, web, contract, Companion module, import helper, its docs and deploy |
| `apps/study/`        | Study: server, web and its docs                                                         |
| `workers/factory/`   | Factory: the Worker, its web app, docs and open-compute deploy                          |
| `workers/markets/`   | Markets: the Worker (authored market data, MCP, runs on the analysis service)           |
| `services/analysis/` | The market analysis service (Python, DuckDB; not an npm workspace)                      |
| `apps/stt/`          | The speech-to-text service (Python; not an npm workspace)                               |
| `plugins/`           | Claude Code plugins and their catalogue, generated from `packages/skills/`              |
| `docs/developers/`   | Repo-wide developer docs: contributing, plugins, the platform and transcripts designs   |
| `deploy/postgres/`   | The Postgres 17 + pgvector image every app's compose uses                               |
| `compose.dev.yaml`   | Local dev dependencies (Postgres, S3, optional worker and stt)                          |
| `compose.study.yaml` | Study's local dev dependencies                                                          |
