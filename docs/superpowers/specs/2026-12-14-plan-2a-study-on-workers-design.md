# Plan 2a: platform migrations, OAuth consent, Study on Workers (without recordings)

Part of [Nrvo on open-compute](2026-12-14-nrvo-on-open-compute-design.md). Plan 1 moved Factory;
plan 2 moves Study. It is split in two:

- **2a (this design):** a migration path for the host and kernel tables, a shared OAuth consent
  screen (Factory gets OAuth), and Study on Workers with spaces, sources, documents, the wiki,
  search (keyword and, with Vectorize, by meaning), the graph and the export, and
  `services/fetch` (the guarded fetcher and git exports, brought forward from plan 3). No
  recordings.
- **2b (later design):** recordings on Workers, with `services/media` (yt-dlp, ffmpeg) and the stt
  hookup brought forward from plan 3. When 2b lands, the Postgres Study (`apps/study/server`) is
  deleted.

## Why

- Study is the first app with real content on the platform. Host and kernel tables are created
  with `CREATE TABLE IF NOT EXISTS` today (`HOST_IDENTITY_DDL`, `KERNEL_CHANGES_DDL`), so the
  first column change after data exists would mean a reset. That has to be fixed before Study.
- Factory has no OAuth consent screen. The host already runs the whole OAuth server
  (`packages/host/src/oauth.ts`: discovery, registration, authorize, token, revoke and the consent
  API); `/oauth/authorize` redirects to `/oauth/consent`, which Factory's web app does not have.
  MCP clients that only sign in with OAuth (claude.ai connectors) cannot connect to Factory.
- Splitting keeps each PR reviewable and proves the module ports on the simpler half first.

## Decisions (made with the owner)

- **Study starts fresh on Workers.** No export or import of Postgres data; nobody depends on it.
- **Modules get Workers copies.** Each of knowledge and documents gets a SQLite/Durable Object
  version beside its Postgres one, with the same op names, inputs, outputs and MCP tool
  descriptions. AutoLogger keeps using the Postgres versions unchanged; plan 3 deletes them.
  (Considered: storage-neutral modules behind an adapter, a 20k-line refactor under AutoLogger
  for an interface that lives one plan; moving Study and AutoLogger together, too large.)
  Media and transcripts are not ported in 2a (recordings are 2b).
- **Vectorize moves into plan 2** (the roadmap had it in plan 3): 1024 dimensions,
  Qwen3-Embedding-0.6B at an OpenAI-compatible `/embeddings` endpoint, as the parent spec says.
  Search by meaning stays optional, as today: without an embedding endpoint, keyword search only.
- **Split 2a / 2b** as above. Postgres Study keeps running until 2b lands.

## Goals

1. Host and kernel tables change through generated migrations, with existing Factory objects
   keeping their data.
2. One consent screen in `@nrvo/ui`, used by Factory now and Study on Workers; an MCP client can
   connect to Factory with OAuth.
3. `workers/study`: the Study web app and MCP server on open-compute, with every op listed below
   working as it does on Postgres (same names, inputs, outputs, descriptions, authorization and
   trust rules), except the recordings ops.

## Non-goals

- Recordings, transcripts, media, the stt profile, YouTube import (2b).
- Moving or deleting AutoLogger, `kernel-pg` or `host-node` (plan 3).
- Copying Study's Postgres data.
- New Study features or op changes. The op catalog is the contract: an agent or plugin that works
  against Postgres Study works against Workers Study.

## Anti-goals (a failure even if it works)

- AutoLogger or Postgres Study changes behaviour (their op catalogs and suites stay byte-identical).
- A Factory object loses data on deploy because of the migration change.
- Trust decisions become reachable by agents (the web-only ops stay web-only).
- An op added outside the registry, or a route beyond the ones CLAUDE.md allows.

## Part 1: migrations for host and kernel tables

- Host and kernel tables move from hand-written DDL to Drizzle schema files that generate
  migrations, like each app's own tables. Each Durable Object class runs **one** migration set
  (Drizzle's durable-sqlite migrator keeps a single journal per database), so an app's Drizzle
  config includes the host and kernel schemas it uses, the way Postgres apps' sets include
  `kernel-pg` and modules today. A host or kernel schema change regenerates every Workers app's set.
- **Existing Factory objects:** they already have a Drizzle journal (Factory's own entries:
  `drizzle/account` 3, `drizzle/team` 2) and host/kernel tables created by the DDL. The baseline
  migration that creates the host and kernel tables is generated after Factory's existing entries.
  Before migrating, an object whose host tables exist but whose journal lacks the baseline records
  the baseline as applied, then migrates as usual. The baseline must equal today's DDL exactly (a
  test compares them), and a test upgrades an object created with the old DDL and data. This holds
  for every deployed Factory object, not only the local daemon's. Generated migrations are never
  edited.
- `packages/kernel/CLAUDE.md`, `packages/host/CLAUDE.md`, the schema-change recipe and the root
  CLAUDE.md say how a host or kernel schema change is made.

## Part 2: shared consent screen

- `@nrvo/ui` gets the consent screen (from Study's `ConsentScreen.tsx`): it reads the request from
  `/api/oauth/requests/:id`, shows client name, redirect host and scope, posts Approve/Deny to
  `/api/oauth/requests/:id/decision` and follows the returned redirect. The app supplies sign-in
  through its gate, as today.
- Factory's web app routes `/oauth/consent` to it, behind its sign-in. Postgres Study switches to
  the shared screen in the same PR (identical behaviour); AutoLogger's `ConsentPage` is left
  alone (it moves in plan 3).
- Factory's README "Agents" section and PR 641's open item are updated: OAuth works, and personal
  access tokens still do.
- A smoke check: an MCP client registers, authorizes through the consent screen, exchanges the
  code and lists Factory's tools.

## Part 3: Study on Workers

**Layout:** `workers/study` (Worker, Durable Objects, contract, web app). The web app is the
existing `apps/study/web` pointed at the new Worker; Study's screens stay the same apart from
recordings, which are hidden until 2b.

**Recording references in 2a** (_my call_): op descriptions stay word-for-word as on Postgres
(2b changes nothing in them). With no recordings, a `@rec_…` citation names a recording that does
not exist and is refused as on Postgres today; `jobs.list` simply returns no recording jobs.

**Objects** (as the parent spec lists them):

- `AccountObject` (host base): identity, teams and members, tokens, OAuth, and the index of spaces
  per team (id, name, team) so `spaces.list` and access checks need no fan-out.
- `TeamObject` per team: the team wiki (pages with a team and no space, their revisions and
  uploads under `teams/<id>/wiki/`), and an index of every page name in the team's spaces, fed by
  each space's outbox. `[[links]]`, backlinks and team-scope graph reads that span spaces resolve
  against it; `wiki.search` on a space with `includeTeam` asks the team object too.
- `SpaceObject` per space (scoped base): the space's sources, documents, wiki pages and
  revisions, graph, the `changes` log, uploads metadata and its jobs. Team role gives space
  access exactly as `apps/study/server/src/scopes.ts` does (owner/admin → manage, member → write,
  missing → `not_found`).
- Writes that cross objects (a new space into the account index, page names into the team index)
  use the outbox from the parent spec. _My call:_ cross-space backlinks and the team graph are
  eventually consistent (they lag a write by the outbox's delay; outputs are otherwise the same).
  `wiki.move` between the team wiki and a space writes the page into the target and removes it
  from the source through the outbox, recorded as a change in both objects so each side can be
  undone.

**Ops:** Study's own (`me.get`, `teams.list`, `spaces.*`, `sources.*`, `tokens.*`, `changes.*`,
`jobs.list`, `knowledge.export`) and the modules' (`documents.*`, `wiki.*`, `graph.*`). The
recordings and transcript ops are left out of the catalog until 2b. Web-only ops stay web-only.

**Background work:** today's job kinds `doc_fetch`, `doc_extract`, `feed_poll` and the embedding
backlog become Workflows (multi-step, retried) started from the space object; `sources.poll` runs
on a Cron trigger.

**`services/fetch`** (from the parent spec, brought forward): a container behind HTTP, called
from the Worker through a signed request. It does what `packages/documents` does on Node today
and a Worker cannot do safely: resolve DNS and connect only to the address it checked (so DNS
rebinding cannot reach localhost or the LAN on the developer's machine), robots, size and time
limits, and extraction (Readability, linkedom, unpdf) in a worker thread with its time limit and
memory cap (`net.ts`, `extractRun.ts`). It also runs the git exports.

**Storage:** documents' originals and wiki body uploads go to R2 through Worker routes with
short-lived signed URLs (file transfers are an allowed non-op route).

**Search:** keyword search on SQLite FTS5 in the space object; search by meaning through
Vectorize (one index, filtered by space), embedding with Qwen3-Embedding-0.6B. Ranking may
differ from Postgres; `apps/study/docs/retrieval-eval.md` is run on the fixture to compare and the
result is reported in the PR, not gated.

**Export:** `knowledge.export` runs in `services/fetch` with `git`, exactly as today: Study's own
GitHub App (its own secrets, separate from Factory's) with the `STUDY_EXPORT_OWNERS` allowlist,
else a local bare repo in the service's volume (the dev default and what tests use). Same repo
layout and tag.

**Analytics:** the PostHog web part for Study (from the parent spec), as Factory has.

## Constraints

- Root and app CLAUDE.md rules: ops in the registry, authorize inside ops, record changes,
  descriptions for agents, erasable TypeScript, Workers never import each other, nothing new
  imports `kernel-pg` or `host-node`.
- Tests in the Workers pool of vitest; Study's module tests ported for the Workers copies.
- Biome passes (pre-push hook).

## Left to the builder

- Package layout of `services/fetch` and the Worker↔service signing.
- Package layout of the Workers module copies (a `workers` entry inside each module package or new
  packages); whatever keeps lint's import rules true.
- Durable Object method shapes, Workflow steps, outbox details, FTS5 tokenizer.
- How the web app is pointed at the Worker and how recordings screens are hidden.
- PR boundaries inside 2a (parts 1 and 2 may ship before part 3).
