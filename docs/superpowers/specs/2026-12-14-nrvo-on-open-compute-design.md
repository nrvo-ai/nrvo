# Nrvo on open-compute, with a Decepticon-style agent layer, skill catalog and graph — design

Date: 2026-12-14. Status: draft for approval.

## Intent and why

Four changes, designed as one layout so nothing is reorganised twice:

1. **Run Nrvo on [open-compute](https://github.com/elliothux/open-compute)** (a self-hosted,
   Cloudflare Workers-compatible platform). Why: the Workers model is easier to reason about, each
   Worker runs in its own isolate, and storage can be private to the unit that owns it. Each
   **session** (AutoLogger) and **space** (Study) becomes its own Durable Object with its own
   SQLite database.
2. **Give autonomous agents one home organised like
   [Decepticon](https://github.com/BitterSecurity/Decepticon/blob/main/docs/architecture.md)**:
   per-agent definition and prompt grouped by tier (orchestrators, specialists), shared contracts in
   their own package, one registry. The Factory orchestrator, leads and reviewers (today a Claude
   Code plugin in `nrvo-ai/agent-factory`) move in. The user runs them to work on nrvo-ai repos, on
   their own Claude subscription.
3. **Replace the Claude Code plugins with a Skillogy-style skill catalog** (Decepticon's
   "Knowledge and tools"): skills authored as `SKILL.md`, built into Neo4j, served by
   `find_skill` / `load_skill` / `traverse`, to Nrvo's own agents and over MCP to anyone's Claude
   Code.
4. **Let agents walk the knowledge graph across a whole show** through a read-only Neo4j copy of
   the wiki and graph.

**Agents run in the user's own Claude Code (the user's choice).** The Factory agents are Claude
Code sessions the user runs on their own machine, logged in with their own subscription, started
by a local runner from this repo (`@nrvo/factory-runner`). Nrvo's server never holds a Claude login
or calls a model. Anyone else uses their own Claude Code against Nrvo's MCP server and skill
catalog. A proxy that runs agents on claude.ai subscriptions from a server (as Decepticon's
`claude_code_handler.py` does) is **excluded**: Anthropic does not allow third-party products to
offer claude.ai login or rate limits, including for Agent SDK agents, unless previously approved.

The target instance is a system-scope open-compute daemon on the developer's machine
(`http://127.0.0.1:8787`).

## Goals

- Every app is a Worker deployed with `ocd cf deploy`; no Node app server, no Postgres.
- Each session, space, show and team is a Durable Object with its own SQLite database, holding its
  data **and** its change log, so each write and its change-log entry commit together.
- An agent layer with the Decepticon shape: one copy of each agent's definition and prompt, one
  registry. A local runner launches the Factory agents as `claude` sessions under the user's login.
- No Claude Code plugins in the repo: skills live in the catalog, agents in the agent layer, the
  Factory scripts, hooks and monitors in the local runner, and developer hooks in the repo's
  `.claude/settings.json`.
- A read-only Neo4j graph per show, team and space that agents walk through a read-only tool.

## Non-goals

- Migrating data: there is no real data; the new system starts empty.
- Rewriting speech-to-text (Python, GPU) or yt-dlp/ffmpeg as Workers.
- Any server-side use of a claude.ai subscription.
- An agent runtime with an API key (`services/agent-runtime`): left out until an agent must run
  without the user (designer's call).

## Anti-goals (a failure even if it works)

- A write whose change-log entry can be lost, or an agent change that can't be undone.
- Anything writing to Neo4j except the sync Worker and the catalog build. Neo4j is never the source
  of truth for wiki or graph data.
- One Durable Object reading another's storage directly.
- Apps importing agents, apps importing each other, modules importing apps.
- Two diverging copies of a skill or an agent prompt.
- A Factory token or GitHub credential reaching a person's browser or an agent's prompt.

## Constraints

- open-compute's supported surface: Workers, D1, KV, R2, Durable Objects (SQLite) and Alarms,
  Queues, Cron, Workflows, Static Assets, Service Bindings, WebSocket Hibernation, Vectorize
  (≤ 1536 dimensions). Containers are partial, so services run as plain Docker services the
  Workers call over HTTP.
- Claude Code (and the Agent SDK, which runs the Claude Code binary) needs a process and a
  filesystem: it cannot run inside a Worker isolate.
- Config with `cloudflare.config.ts` and the cf + Vite plugin v2 workflow; deploy with
  `ocd cf deploy`. TypeScript, npm workspaces, Biome stay.

## Approaches considered

**Unit of isolation:** one Worker per app with modules bundled; one Worker per module; **one
Durable Object per session or space — chosen** (per-unit isolation and SQL). Shows and teams get
objects too (designer's call).

**Neo4j for the wiki/graph:** **read-only copy agents walk — chosen**. Rejected: Neo4j as source of
truth (splits undo, loses isolation); show graph in SQLite without Neo4j (clumsier traversal).

**How agents run and are paid for:** all in Nrvo on API keys; a hybrid (autonomous agents in Nrvo
on an API key, people's own Claude Code for the rest); **the user's own Claude Code on their
subscription — chosen**, because the user runs Factory to work on nrvo-ai on their subscription. A
subscription proxy was ruled out by Anthropic's terms.

**Starting the Factory agents locally:** **a local runner in the repo, no plugin — chosen** (one
copy of each prompt, Decepticon layout kept); keeping `agent-factory` as the one plugin (works
today, but skills and prompts in two places).

**Superseded:** an earlier draft kept the `agent-factory` plugin whole under `plugins/`; the hybrid
choice dissolves it into the agent layer, catalog and local runner.

## Design

### Layout

```
workers/                         one folder per Worker; replaces apps/
  autologger/                    routes, ops, MCP, static web; src/objects/ SessionObject,
                                 ShowObject, TeamObject; web/; cloudflare.config.ts
  study/                         src/objects/ SpaceObject, TeamObject; web/
  factory/                       src/objects/ TeamObject (board, cards, leads); web/
  skills/                        Skillogy-style REST: /v1/skills:find, :load, :traverse; also
                                 mounted as MCP tools (find_skill, load_skill, traverse) on each
                                 app's MCP server
  graph-sync/                    Queue consumer: wiki/graph changes → Neo4j
packages/
  kernel/                        ops registry, change log and undo, scopes, auth/OAuth/MCP host;
                                 storage behind an interface a Durable Object's SQLite implements
  ui/                            unchanged
  knowledge/ transcripts/ media/ documents/   modules, bundled into app Workers
  agents-core/                   @nrvo/agents-core: AgentSpec, AgentRole, RegistryEntry, run and
                                 tool contracts, skill-catalog types
  agents/                        @nrvo/agents (Decepticon's agents/ + prompts/):
    src/registry.ts              the one list of agents
    src/orchestrators/           factory-orchestrator.ts
    src/specialists/             lead.ts, plan-reviewer.ts, code-reviewer.ts
    prompts/orchestrators/       factory-orchestrator.md   (from skills/orchestrate/SKILL.md)
    prompts/specialists/         lead.md, plan-reviewer.md, code-reviewer.md
    hooks/                       Claude Code hook scripts per role (from agent-factory hooks/)
    evals/  test/  CLAUDE.md     CLAUDE.md: the recipe for adding an agent
  skills/                        @nrvo/skills: the catalog source (Decepticon's skills/**)
    shared/                      skills several roles use
    autologger/  study/          from plugins/autologger/skills, plugins/study/skills
    factory/                     from plugins/agent-factory/skills (create-github-app, status, stop)
    dev/                         from plugins/nrvo-dev/skills (task, stack, start-here, file-issue)
    vendor/<name>/               pinned external skills (React ones), with source URL and sha
    builder/                     builds SKILL.md files into a Cypher dump (Skillogy's builder)
    evals/                       trigger evals moved from each plugin's evals/
  graph/                         @nrvo/graph: Neo4j client, wiki projection, read-only queries,
                                 catalog sync (applies the built dump; digest marker);
                                 graph.walk served as an MCP tool by workers/skills
  factory-runner/                @nrvo/factory-runner: the local command (`npx @nrvo/factory`) the
                                 user runs on their machine: registers as an orchestrator, watches
                                 Factory's inbox, launches `claude` sessions (orchestrator, leads)
                                 under the user's login with prompts from @nrvo/agents, hooks via
                                 --settings, MCP to Factory and the skill catalog; git credential
                                 helper and gh wrapper fetch per-run GitHub tokens from Factory;
                                 status/stop commands. From agent-factory's scripts/
services/                        not Workers; Docker services
  stt/                           moved from apps/stt, unchanged
  media/                         yt-dlp, YouTube sign-in, ffmpeg behind HTTP
  fetch/                         guarded document fetcher and git exports behind HTTP
  neo4j/                         compose and config: one server for show graphs and the catalog
.claude/settings.json            repo hooks for people working on Nrvo in their own Claude Code
                                 (from nrvo-dev's guard-edits etc.); scripts/claude-hooks/
docs/  biome.json  package.json
```

`plugins/` and `.claude-plugin/marketplace.json` are removed.

### Data and storage mapping

| Today                                                  | On open-compute                                                                                                                                                                                                                                                  |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Postgres schemas per module                            | Tables in the owning Durable Object's SQLite                                                                                                                                                                                                                     |
| Kernel identity (users, teams, sign-in, OAuth tokens)  | One `AccountObject` Durable Object (SQLite) per app Worker, plus an index of sessions/spaces/shows and who may see them. _(Changed while planning: D1 has no interactive transactions, so sign-up, invites and token writes could not commit atomically there.)_ |
| `kernel.changes`                                       | In each Durable Object, same storage transaction as the change                                                                                                                                                                                                   |
| `kernel.jobs`                                          | Workflows for multi-step jobs (Factory GitHub events and PR checks, AutoLogger import → transcribe); Queues only for simple fan-out (graph sync)                                                                                                                 |
| `LISTEN/NOTIFY` + `ws`; long-poll `watch`              | WebSockets (hibernation) on the owning object; long-polls wait there                                                                                                                                                                                             |
| S3 / presigned URLs                                    | R2 through Worker routes issuing short-lived signed URLs                                                                                                                                                                                                         |
| pgvector + `EMBED_URL` (Qwen3-Embedding-4B, 2560 dims) | Vectorize, 1024 dims; the embedding endpoint serves **Qwen3-Embedding-0.6B** (user's choice: fits the 1536 limit; no re-indexing, data starts empty). The skill catalog uses the same model                                                                      |

Cross-object writes (account index, show summaries) use an outbox retried until applied: every change
is recorded; cross-object state is eventually consistent.

### Agents

- Each agent has a definition (`src/<tier>/<name>.ts`: role, prompt path, hook set, allowed skill
  paths, MCP servers) and a prompt (`prompts/<tier>/<name>.md`), listed in `src/registry.ts`.
- `@nrvo/factory-runner` runs on the user's machine and does what agent-factory's scripts do today:
  launch-lead, inbox monitor, orchestrator register/state, write-credentials, git credential helper,
  `gh` guard, lead stop gate, follow-up checks, status and stop. It reads agent definitions from
  `@nrvo/agents` and launches `claude` with them. Factory's Worker keeps the board, inbox and
  GitHub tokens; the runner authenticates with a Factory personal access token.
- Agents change data only through ops (MCP, as the user), read graphs only through `graph.walk`,
  and load skills only through the catalog, restricted per role to catalog paths (Decepticon's
  per-role prefixes).
- Rule text in `CLAUDE.md` and `ARCHITECTURE.md` stays "Apps never call an LLM"; AI work happens in
  Claude Code sessions connected over MCP.

### Skill catalog

- Source: `packages/skills/**/SKILL.md` (frontmatter as today). The builder emits a Cypher dump
  with skills, their roles and links; `@nrvo/graph` applies it to Neo4j on deploy, using a digest
  marker so unchanged releases do nothing (Skillogy's pattern).
- `workers/skills` serves find/load/traverse over REST (for the builder, tests and future services) and as MCP tools on every
  app's MCP server (for people's own Claude Code). Over MCP, a person sees the `shared/` skills and
  their app's folder; agents see their role's paths.
- Skill evals keep at least two should/should-not cases per skill, run against the catalog.

### Graph copy

- Every recorded wiki/graph change is queued after commit; `workers/graph-sync` applies it with
  `@nrvo/graph`. One Neo4j server holds show, team and space graphs (scope property on each node)
  and the skill catalog (separate labels). `graph.walk` filters by scopes the caller can open.
- Rebuildable from the change logs; may lag a moment.

### Dependency direction (Biome)

`workers/<app> → modules → kernel`; `workers/skills`, `workers/graph-sync` → `@nrvo/graph` →
kernel; `@nrvo/skills` builder → graph; `@nrvo/factory-runner → @nrvo/agents → @nrvo/agents-core`
(no kernel, no Worker: the runner talks to Factory over MCP/HTTP). Workers never import each other
(Service Bindings). Kernel, ui and modules never import agents, skills, graph, the runner or a
Worker.

### Product analytics (PostHog)

- PostHog Cloud; the project key is a Worker secret. Without a key nothing is sent (local dev and
  tests stay offline). Self-hosting PostHog is out: it needs ClickHouse, Kafka and more.
- The router sends one `op_ran` event per op: app, op, surface, via, agent client name, user id,
  duration, success and error code. Op inputs and results are never sent.
- Uncaught Worker errors are sent as PostHog exceptions with the op name.
- Each web app loads `posthog-js` for page views, identified by user id. Session replay is off
  (screens show transcripts and private notes). No feature flags yet.
- Factory gets this in plan 1; Study and AutoLogger add the web part in their own plans.

### Developer workflow

People working on Nrvo use their own Claude Code (their subscription). The repo's
`.claude/settings.json` carries the hooks (protected migrations, secrets, follow-ups) and the
skill catalog MCP server; dev skills come from `packages/skills/dev/`. Local stacks use the cf/Vite
dev server per worktree; the shared daemon is for deploys.

### Build order

1. open-compute port, app by app: Factory, Study, AutoLogger (`workers/`, Durable Objects,
   Queues/Workflows, R2, Vectorize, `services/stt|media|fetch`).
2. Neo4j and the skill catalog (`services/neo4j`, `@nrvo/graph`, `@nrvo/skills`, `workers/skills`);
   the plugins' skills move in and `plugins/` is removed.
3. Agent layer and local runner (`@nrvo/agents-core`, `@nrvo/agents`, `@nrvo/factory-runner`);
   the Factory agents move in from `nrvo-ai/agent-factory`.
4. Graph copy (`workers/graph-sync`, `graph.walk`).

## Left to the builder

- Exact TypeScript shapes, Durable Object methods, Queue messages, catalog schema.
- ORM/driver on Durable Object SQLite; Workers test setup.
- How the runner isolates leads (a worktree per lead, as agent-factory does today, is the minimum).
- What show/team objects keep as summaries.
- Afterwards, archiving `nrvo-ai/agent-factory` — confirm with the owner first.
