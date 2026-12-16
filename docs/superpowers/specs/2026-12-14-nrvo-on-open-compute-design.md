# Nrvo on open-compute, with an agent layer, generated plugins and team graph ops — design

Date: 2026-12-14. Revised 2026-12-15: Neo4j, Vectorize, Queues, Cron and the skill server are
out; the target is self-hosted open-compute only (see "Revision 2026-12-15" at the end). Status:
plans 1, 2a-1 to 2a-4a and 5 built (agent-factory moved into this repo during plan 5); the rest
is the roadmap.

## Intent and why

Four changes, designed as one layout so nothing is reorganised twice:

1. **Run Nrvo on [open-compute](https://github.com/elliothux/open-compute)** (a self-hosted,
   Cloudflare Workers-compatible platform). Why: the Workers model is easier to reason about, each
   Worker runs in its own isolate, and storage can be private to the unit that owns it. Each
   **show** (AutoLogger) and **space** (Study) becomes its own Durable Object with its own SQLite
   database.
2. **Give autonomous agents one home organised like
   [Decepticon](https://github.com/BitterSecurity/Decepticon/blob/main/docs/architecture.md)**:
   per-agent definition and prompt grouped by tier (orchestrators, specialists), one registry. The
   Factory orchestrator, leads and reviewers (today a Claude Code plugin in
   `nrvo-ai/agent-factory`) move in. The user runs them to work on nrvo-ai repos, on their own
   Claude subscription.
3. **One source for every skill, built into Claude Code plugins.** Skills are authored once as
   `SKILL.md` in `packages/skills`; a builder generates the plugins people and the Factory agents
   load. No skill server: everyone who uses the skills uses Claude Code (the owner's answer).
4. **Let agents walk the knowledge graph across a whole team** through a few bounded graph ops on
   an index the team's object keeps, fed by its spaces and shows.

**Agents run in the user's own Claude Code (the user's choice).** The Factory agents are Claude
Code sessions the user runs on their own machine, logged in with their own subscription, started
by a local runner from this repo (`@nrvo/factory-runner`). Nrvo's server never holds a Claude login
or calls a model. Anyone else uses their own Claude Code against Nrvo's MCP servers and the
generated plugins. A proxy that runs agents on claude.ai subscriptions from a server (as
Decepticon's `claude_code_handler.py` does) is **excluded**: Anthropic does not allow third-party
products to offer claude.ai login or rate limits, including for Agent SDK agents, unless
previously approved.

**Self-hosted only (the owner's answer).** The target is a system-scope open-compute daemon on the
owner's machine (`http://127.0.0.1:8787`). Nothing is paid for: no Cloudflare account, no R2 or
any other hosted storage. The daemon's R2 is a local store on the machine's disk and costs
nothing.

## Goals

- Every app is a Worker deployed with `ocd cf deploy`; no Node app server, no Postgres.
- Each show, space and team is a Durable Object with its own SQLite database, holding its data
  **and** its change log, so each write and its change-log entry commit together.
- Search by keyword and by meaning inside the object that owns the content, at the scale of one
  show holding a whole YouTube channel's archive (the owner's target: the YMH Studio channel).
- Agents walk a team's graph through bounded, capped ops; they never get a query language.
- An agent layer with the Decepticon shape: one copy of each agent's definition and prompt, one
  registry. A local runner launches the Factory agents as `claude` sessions under the user's login.
- One copy of each skill; the plugins in the repo are generated from it.

## Non-goals

- Migrating data: there is no real data; the new system starts empty.
- Rewriting speech-to-text (Python, GPU) or yt-dlp/ffmpeg as Workers.
- Any server-side use of a claude.ai subscription.
- An agent runtime with an API key (`services/agent-runtime`): left out until an agent must run
  without the user (designer's call).
- Real Cloudflare as a deploy target, and any paid hosted service.
- A graph database, or a read-only copy wider than a team. If a wider scope is ever needed, a
  read-only analytics copy (DuckDB or Postgres) fed by the same rebuildable projections is the
  path (designer's call); it is not planned.
- Serving skills over MCP to clients other than Claude Code.

## Anti-goals (a failure even if it works)

- A write whose change-log entry can be lost, or an agent change that can't be undone.
- Isolation that depends on a filter the app must remember to write (a shared index or database
  holding several teams' data, filtered by a scope property).
- A derived copy (team index, vectors) that cannot be rebuilt from the objects that own the data.
- One Durable Object reading another's storage directly.
- Apps importing agents, apps importing each other, modules importing apps.
- Two diverging copies of a skill or an agent prompt (hand edits to generated plugins included).
- A Factory token or GitHub credential reaching a person's browser or an agent's prompt.

## Constraints

- **The platform surface Nrvo uses** is the part of open-compute proven on the daemon: Workers,
  Durable Objects (SQLite) and their alarms, Workflows (started from code), R2 (local), Static
  Assets, Service Bindings, WebSocket Hibernation. Not used:
  - **Cron triggers:** with one, the daemon adds a second deployment on every deploy, after which
    every call from a Workflow into a Durable Object fails with `DO_VERSION_STALE`.
  - **Workflow `schedules`:** the daemon refuses the bundle (`BUNDLE_INVALID`).
  - **Queues, Vectorize, D1, KV:** not needed; each would be another store or path to keep in
    step. Scheduled work runs from Durable Object alarms (`ownAlarmAt` / `onAlarm` in
    `@nrvo/host`).
- Containers are partial, so services run as plain Docker services the Workers call over signed
  HTTP.
- A Durable Object's SQLite holds at most 2 MB in one value and binds at most 100 parameters per
  query. Isolate memory is assumed to be Cloudflare's 128 MB.
- Claude Code (and the Agent SDK, which runs the Claude Code binary) needs a process and a
  filesystem: it cannot run inside a Worker isolate.
- Config with `cloudflare.config.ts` and the cf + Vite plugin v2 workflow; deploy with
  `ocd cf deploy`. TypeScript, npm workspaces, Biome stay.

## Approaches considered

**Unit of isolation:** one Worker per app with modules bundled; one Worker per module; **one
Durable Object per show or space — chosen** (per-unit isolation and SQL). Teams and accounts get
objects too. _Revised:_ AutoLogger's unit was a session; it is now the **show**, with sessions as
rows. Entities, citations and moments are read across a show's sessions, so per-session objects
would turn each of those reads into a fan-out and make undo span objects. A live show's write rate
is unknown, but a few people logging write a few times a second, far within one object.

**Cross-scope graph:** a read-only Neo4j copy (the first draft); a team graph in SQLite read by a
graph tool; **a derived index in the TeamObject, read by bounded graph ops — chosen**. Neo4j was
dropped: self-hosted Neo4j has one database without per-user access control, so isolation would
be a filter the app writes; it is a second consumer of every change and every revert; it is a JVM
service to run; and a team's graph (about 100k pages at 50 spaces) fits in SQLite and memory.
Neo4j as source of truth was rejected earlier (splits undo, loses isolation).

**Vectors:** pgvector (Postgres is being deleted); Vectorize (one shared index filtered by scope,
another copy to keep in step, a 1536-dimension limit); a vector database as a Docker service (the
same filter problem); **vectors in the owning object's SQLite, searched in memory — chosen**.

**Skills:** a Neo4j-backed catalog with `find_skill` / `load_skill` / `traverse` (the first
draft); a JSON catalog served over MCP; **one source built into Claude Code plugins — chosen**.
Replacing plugins with MCP lookups would lose Claude Code's own skill discovery, and every user of
the skills uses Claude Code.

**How agents run and are paid for:** all in Nrvo on API keys; a hybrid; **the user's own Claude
Code on their subscription — chosen**. A subscription proxy was ruled out by Anthropic's terms.

**Starting the Factory agents locally:** **a local runner in the repo — chosen**, launching
`claude` with the generated plugin; keeping `agent-factory` as its own plugin repo (skills and
prompts in two places).

## Design

### Layout

```
workers/                         one folder per Worker; replaces apps/
  autologger/                    routes, ops, MCP, static web; src/objects/ AccountObject,
                                 ShowObject (sessions as rows), TeamObject; web/
  study/                         src/objects/ AccountObject, SpaceObject, TeamObject; web/
  factory/                       src/objects/ AccountObject, TeamObject (board, cards, leads); web/
packages/
  kernel/  host/                 ops registry, change log and undo, scopes, outbox, alarms,
                                 auth/OAuth/MCP host on Durable Object SQLite
  ui/                            unchanged
  knowledge/ transcripts/ media/ documents/   modules; each has one Workers copy shared by the
                                 apps that use it (show or space as its scope)
  skills/                        @nrvo/skills: the one source of skills
    shared/  autologger/  study/  factory/  dev/
    vendor/<name>/               pinned external skills, with source URL and sha
    builder/                     generates plugins/ from the folders above
    evals/                       trigger evals moved from each plugin's evals/
  factory-runner/                @nrvo/factory-runner: the local command (`npx @nrvo/factory`):
    agents/orchestrators/        factory-orchestrator.{ts,md}
    agents/specialists/          lead, plan-reviewer, code-reviewer .{ts,md}
    agents/registry.ts           the one list of agents
    hooks/                       Claude Code hook scripts per role
    src/                         register as orchestrator, watch Factory's inbox, launch `claude`
                                 sessions with the generated plugin; git credential helper and gh
                                 wrapper fetching per-run GitHub tokens; status/stop
plugins/                         GENERATED by @nrvo/skills' builder (committed so the marketplace
                                 installs from git; CI fails when they differ from the source)
services/                        not Workers; Docker services
  stt/                           moved from apps/stt, unchanged
  media/                         yt-dlp, YouTube sign-in, ffmpeg behind HTTP
  fetch/                         guarded document fetcher, extraction, feeds, git exports
  embed/                         the embedding model behind an OpenAI-compatible /embeddings
.claude/settings.json            repo hooks for people working on Nrvo in their own Claude Code
docs/  biome.json  package.json
```

### Data and storage mapping

| Today                                                  | On open-compute                                                                                                                                                                     |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Postgres schemas per module                            | Tables in the owning Durable Object's SQLite                                                                                                                                        |
| Kernel identity (users, teams, sign-in, OAuth tokens)  | One `AccountObject` per app Worker, plus an index of shows/spaces and who may see them (D1 has no interactive transactions, so it is not used)                                      |
| `kernel.changes`                                       | In each Durable Object, same storage transaction as the change                                                                                                                      |
| `kernel.jobs`                                          | Job rows in the owning object; Workflows for multi-step work, started through its outbox; scheduled work (feed polls, embedding backlog, stuck-job reaping) from the object's alarm |
| `LISTEN/NOTIFY` + `ws`; long-poll `watch`              | WebSockets (hibernation) on the owning object; long-polls wait there                                                                                                                |
| S3 / presigned URLs                                    | The daemon's local R2, through Worker routes issuing short-lived signed URLs                                                                                                        |
| pgvector + `EMBED_URL` (Qwen3-Embedding-4B, 2560 dims) | Vectors in the owning object's SQLite (below); `services/embed` serves **Qwen3-Embedding-0.6B**, 1024 dimensions                                                                    |
| Cross-show / cross-space graph reads                   | A derived graph index in the `TeamObject` (below)                                                                                                                                   |

Cross-object writes (account index, team index) use the outbox, retried until applied: every
change is recorded; cross-object state is eventually consistent. The outbox deletes a message once
delivered, so every derived copy has a **resend** op that re-sends the owner's full state; a copy
is rebuilt by clearing it and asking each owner to resend.

### Search by meaning

- **Embeddings** come from `services/embed` (Qwen3-Embedding at an OpenAI-compatible
  `/embeddings` endpoint), called over signed HTTP like `services/fetch`. Apps still never call an
  LLM: an embedding model is not one, as ARCHITECTURE.md already allows.
  - **Model:** Qwen3-Embedding-0.6B, whose native size is 1024 dimensions. The storage below has
    no dimension limit, so the 4B model truncated to 1024 dimensions is a later swap, decided by
    the retrieval eval; the model name is stored beside every vector so a swap re-embeds.
- **Write path:** a content write marks its chunks dirty in the same transaction. The object's
  alarm starts a Workflow that embeds dirty chunks in batches and writes the vectors back through
  an internal op. Vectors are derived: they are not recorded for undo, and a revert re-dirties the
  chunks it touches.
- **Storage, per chunk:** text hash, model name, a **1-bit vector** (1024 bits, 128 bytes) and an
  **int8 vector** (1 KB) with its scale.
- **Query path:** embed the query (one call); scan the 1-bit vectors in memory by Hamming
  distance; rescore the best 200 with their int8 vectors read from SQLite (in batches under the
  100-parameter limit); fuse with FTS5 keyword ranking by reciprocal rank (RRF), as Postgres
  search does today.
- **Scale:** the target is one show holding a whole YouTube channel's archive (the YMH Studio
  channel): roughly 100k–200k chunks. Its 1-bit vectors take 13–26 MB in memory, the int8 ones
  100–200 MB on disk. A scan is a few milliseconds. The design holds to about 500k chunks per
  object (64 MB of 1-bit vectors); past that, the next step is coarser clustering inside the
  object, not a shared index.
- **Team-scope search** fans out: the router asks each readable show or space in parallel (at
  most 32 in flight), each returns its top results, and the results merge by RRF.

### Team graph index

- **What it holds:** in the `TeamObject`, nodes (page id, home show or space, title, aliases,
  kind, link and citation counts) and edges (from, to, kind `link | cocite | hub`, weight). It is
  derived: the shows and spaces own the pages.
- **How it is fed:** every wiki write and every revert in a show or space enqueues
  `graph.upsertPage` or `graph.removePage` in its outbox, idempotent by page id and revision.
  `graph.resend` (internal) re-sends a show's or space's whole graph.
- **Reads:** within one show or space, graph ops stay local and synchronous as today
  (`graph.entity`, `graph.entities`, `wiki.communities`). Team-scope ops read the index:
  - `graph.describe` (scope): page kinds, counts, hubs, communities, orphans; the map an agent
    reads first.
  - `graph.neighbors` (entity, depth ≤ 3, kinds, edge kinds, limit).
  - `graph.path` (from, to, max depth): shortest paths, with each edge explained.
  - `wiki.suggestions` (scope, `duplicates | links`): duplicate pages (nearest neighbours at a
    high cutoff, grouped by connected components, then a name or alias check) and missing links
    (citation overlap between unlinked pages). It returns candidates only; an agent merges or links
    through the existing recorded write ops.
- Every result is capped (at most 200 nodes) and says how current it is (`asOf`). Authorization
  happens once: the router checks the role and the index is read only for shows and spaces the
  caller may open.
- **`wiki.move` across objects** is undone by a compensating move, never by reverting one side
  alone.

### Agents

- Each agent has a definition (`agents/<tier>/<name>.ts`: role, prompt, hook set, plugin and
  skill paths, MCP servers) and a prompt (`agents/<tier>/<name>.md`), listed in
  `agents/registry.ts`, all in `@nrvo/factory-runner`.
- The runner runs on the user's machine and does what agent-factory's scripts do today:
  launch-lead, inbox monitor, orchestrator register/state, write-credentials, git credential
  helper, `gh` guard, lead stop gate, follow-up checks, status and stop. It launches `claude` with
  the generated plugin (`--plugin-dir`), the role's hooks and Factory's MCP. Factory's Worker keeps
  the board, inbox and GitHub tokens; the runner authenticates with a Factory personal access
  token.
- Agents change data only through ops (MCP, as the user) and read graphs only through the graph
  ops above.
- Rule text in `CLAUDE.md` and `ARCHITECTURE.md` stays "Apps never call an LLM"; AI work happens in
  Claude Code sessions connected over MCP.

### Skills

- Source: `packages/skills/**/SKILL.md` (frontmatter as today). The builder writes one plugin per
  audience into `plugins/` (dev, study, autologger, factory roles) and the marketplace file.
  Generated files carry a header saying so; CI rebuilds and fails on a difference.
- Skill evals keep at least two should/should-not cases per skill.

### Dependency direction (Biome)

`workers/<app> → modules → host → kernel`; `@nrvo/factory-runner` imports no kernel and no Worker
(it talks to Factory over MCP/HTTP); `@nrvo/skills`' builder imports nothing of Nrvo's. Workers
never import each other (Service Bindings). Kernel, ui and modules never import the runner, the
skills or a Worker.

### Product analytics (PostHog)

- PostHog Cloud; the project key is a Worker secret. Without a key nothing is sent (local dev and
  tests stay offline). Self-hosting PostHog is out: it needs ClickHouse, Kafka and more.
- The router sends one `op_ran` event per op: app, op, surface, via, agent client name, user id,
  duration, success and error code. Op inputs and results are never sent.
- Uncaught Worker errors are sent as PostHog exceptions with the op name.
- Each web app loads `posthog-js` for page views, identified by user id. Session replay is off
  (screens show transcripts and private notes). No feature flags yet.

### Developer workflow

People working on Nrvo use their own Claude Code (their subscription). The repo's
`.claude/settings.json` carries the hooks (protected migrations, secrets, follow-ups); dev skills
come from the generated dev plugin. Local stacks use the cf/Vite dev server per worktree; the
shared daemon is for deploys.

### Build order

1. **Plan 1 (done):** platform (`@nrvo/kernel`, `@nrvo/host`) and Factory on open-compute.
2. **Plan 2a-1 to 2a-3 (done):** generated host/kernel migrations and OAuth consent; Study's own
   ops, MCP, OAuth and web app; documents and `services/fetch`.
3. **Plan 2a-4:** Study's wiki on Workers (the knowledge module's one Workers copy, written for
   shows and spaces), the team page-name and graph index with `graph.resend`, `services/embed` and
   search by meaning inside each space, and export.
4. **Plan 2b:** recordings on Workers with `services/media` and stt, then delete Postgres Study.
5. **Plan 3:** AutoLogger on Workers with `ShowObject` as the unit and the same module copies,
   then delete `kernel-pg`, `host-node` and the Postgres module copies.
6. **Plan 4:** team graph ops (`graph.describe`, `graph.neighbors`, `graph.path`) and
   `wiki.suggestions`.
7. **Plan 5:** `@nrvo/skills` and its builder; today's plugins become generated output.
8. **Plan 6:** `@nrvo/factory-runner` with the agent definitions; the Factory agents move in from
   `nrvo-ai/agent-factory`. (As built: the agents moved in with Plan 5, and Plan 6 made the
   orchestrator a program inside the agent-factory plugin, `factory.mjs`, with no separate package
   or agent registry; see `docs/superpowers/specs/2026-12-15-plan-6-factory-program-design.md`.)

## Left to the builder

- Exact TypeScript shapes, Durable Object methods, outbox messages, chunk sizes and the in-memory
  vector cache's invalidation.
- How the runner isolates leads (a worktree per lead, as agent-factory does today, is the minimum).
- What team objects keep beyond the graph and page-name index.
- Afterwards, archiving `nrvo-ai/agent-factory`: confirm with the owner first.

## Revision 2026-12-15

After an expert review and the owner's answers:

- **Removed:** `services/neo4j`, `@nrvo/graph`, `workers/graph-sync`, `graph.walk`, the Cypher
  catalog build, `workers/skills` and its MCP tools, `@nrvo/agents-core` and `@nrvo/agents` (folded
  into the runner), Queues, Cron, Vectorize, and the goal of having no plugins in the repo.
- **Changed:** AutoLogger's object is the show, not the session; vectors live in each object;
  plugins are generated from one skill source; the target is self-hosted only.
- **Owner's answers it rests on:** one show ≈ a whole YouTube channel's archive; team scope may
  grow later; live write rate unknown; skills are only needed as plugins; no paid storage.
