# Platform modules — design

Status: proposal (2026-12-10), since built step by step (the "as built" sections override the plan).
Splits what was AutoLogger into a small **kernel**, reusable **modules** (media, transcripts,
knowledge) and thin **variant apps** (AutoLogger for productions; later a Student variant for class
recordings, study guides and note videos). The result is Nrvo: the kernel, host and modules are the
platform, and AutoLogger and Study are apps on it (root `ARCHITECTURE.md`). Each module is
self-contained for agents (own `CLAUDE.md`, `.claude/`, Postgres schema, tests) and is
**process-ready**: in-process today, movable to its own service later without a redesign.

Companion to [transcripts-v2.md](transcripts-v2.md), which becomes the transcripts module.

## Decisions (from the design review)

| Area                 | Decision                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Variants             | Separate apps (own domain words, UI, skills, MCP tool list) built on shared modules; may share one deployment or run their own |
| Boundary             | In-process modules with RPC-shaped ops and an async host interface; a separate process later is a deployment change            |
| Knowledge vocabulary | Generic core (spaces, pages, links, revisions, source citations); page kinds and their required sections come from the variant |
| Extent               | Whole platform, mapped now; extracted in order kernel → knowledge → transcripts (after phase 1 merges) → media                 |
| Exception            | `apps/stt` stays a separate Python process (GPU, other language)                                                               |

## Why the boundaries are where they are

Today every op imports `core/authz.ts` (shows/sessions/teams), `core/bus.ts` (topics are
`session:` / `show:` / `user:` literals), `core/op.ts` (`OpName` is one union in
`apps/autologger/contract/src/ops.ts`) and `db/schema.ts` (one file; `changes.entity` is a fixed enum).
The wiki reaches sessions through citations, `graph.ts` imports wiki, comments and embeddings,
and `moments.search` joins events, topics, transcripts, comments and wiki citations. So the
kernel must stop knowing AutoLogger's nouns, and cross-module features need a home that is
not any one module.

## Module map

```
packages/kernel-pg        identity, tenancy (teams), generic scopes + authz hooks, ops registry,
                       change log + undo, realtime bus, jobs queue, ids, errors, MCP/RPC surfaces
packages/media         recordings (sources): upload, YouTube/playlists, S3, waveform,
                       comments, compilations; talks to nothing but kernel
packages/transcripts   runs, edits, read model, speakers, STT client (apps/stt), embeddings of
                       transcript windows; depends on the kernel only and reaches recordings
                       through its host (a run belongs to a recording)
packages/knowledge     wiki spaces, pages, revisions, links, uploads, citations, lint, graph;
                       depends on kernel only — reaches sources via its host interface
packages/documents     document sources (papers, posts, docs pages): allowlist, fetch + snapshot,
                       extraction into sections, feeds, quote anchors; depends on kernel only,
                       own migrations folder (see study-variant.md, "Documents as built")
packages/ui            browser code variants share: design system, theme, patterns, the feed
                       table, wiki and transcript views; links and URLs come from the variant
                       through UiProvider (see study-variant.md, "UI as built")
apps/stt               Python STT service (separate process)

apps/autologger        the AutoLogger variant (server, web, contract, companion, importer):
                       shows, sessions, events, categories/hotkeys, transport, topics,
                       dashboards, Companion; wires modules together; owns cross-module
                       features (search, moments)
packages/host-node          the shell every app shares: sign-in, OAuth, tokens, MCP, RPC and
                       WebSocket transport, web serving; knows no module
apps/study             the Study variant (server, web, scripts): research wikis from trusted
                       documents and recordings, exported as Claude Code skills (study-variant.md)
```

Dependency rule (enforced by Biome `noRestrictedImports`, see Enforcement): every module depends
on the kernel only; variants depend on any module; **modules never import a variant or each
other** and are wired together through the variant's hosts (transcripts reaches recordings, and
knowledge reaches transcripts, by asking its host).

## Kernel

What every module needs, with AutoLogger's nouns removed:

- **Scopes instead of shows/sessions.** A scope is `{ kind, id }` registered by the variant
  (AutoLogger: `team`, `show`, `session`; Student: `team`, `course`, `lecture`). The variant
  supplies `resolveScope(kind, id) → { teamId, parent? }` and
  `access(actor, scope) → 'read' | 'write' | null`. The kernel's `requireScope(ctx, scope, level)`
  replaces `requireShow` / `requireSession` inside modules; variants keep their own helpers.
  Missing access still answers `not_found`.
- **Ops registry.** `defineOp` takes a module-namespaced name (`knowledge.wiki.upsert` →
  MCP tool `wiki_upsert` by the variant's naming map). Each module ships its op inputs/outputs in
  its own contract entry (`@nrvo/knowledge/contract`); the variant composes the
  registry and the typed RPC client from the modules it uses, so `OpName` becomes a union the
  variant builds, not one hand-kept file.
- **Change log.** `ctx.record({ module, entity, id, scope, before, after })`; `entity` is a
  string owned by the module, and each module registers a `revert(entity, before, after)`
  handler. `changes.*` ops (list, revert, revertGroup) live in the kernel and dispatch to it.
  Groups still span modules in one transaction.
- **Realtime.** Topics become `scope:<kind>:<id>` and `user:<id>`; messages are
  `{ module, entity, op, id, data? }`. Variants map scopes to their WebSocket endpoints.
- **Jobs.** The queue table and runner are kernel; modules register handlers by job kind.
- **Schema.** Kernel tables (users, teams, members, tokens, OAuth, changes, jobs) in the
  `kernel` Postgres schema; each module has its own (`media`, `transcripts`, `knowledge`) via
  Drizzle `pgSchema`, with its own migrations folder. Cross-schema foreign keys only point
  **down** the dependency graph (knowledge → kernel, transcripts → media); everything else is an
  id plus a host lookup.

## Module anatomy

```
packages/<module>/
  CLAUDE.md            rules for agents working here (lean; points to this doc)
  src/contract/        Zod inputs/outputs + entity types (published as ./contract)
  src/schema.ts        pgSchema('<module>') tables; drizzle.config for its migrations
  src/ops/             defineOp files
  src/host.ts          the HostInterface the variant must implement
  src/config.ts        what the variant configures (e.g. page kinds)
  src/jobs/            job handlers
  src/web/             React components/hooks the variants mount (optional)
  test/                ops-level tests against real Postgres, with a fake host
```

A module's workflows (add a page kind, add an extractor, …) live next to its code: a "Read when …"
list in the package's `CLAUDE.md` and a recipe file per task in `packages/<module>/recipes/`
(e.g. `packages/knowledge/recipes/add-page-kind.md`); agents live in
`plugins/nrvo-dev/agents/` only if one clearly earns its place. See
[plugins.md](plugins.md).

**Process-ready rules** (what keeps "move to its own service" a deployment change):

1. Ops take and return JSON only (already true).
2. A module calls its host only through `host.ts`, whose functions are `async` and take plain
   ids — never a Drizzle row, never `ctx.db` of another module.
3. No module reads another module's tables. Shared reads go through the owner's ops or host
   functions.
4. Accept the trade-off explicitly: in-process, host calls share the transaction; out of process
   they are RPC and lose atomicity. Nothing may _depend_ on cross-module atomicity for
   correctness except the change-log group, which is kernel.

## Knowledge module

Generic core: **spaces** (a layer of pages bound to a scope: AutoLogger's show wiki and team
wiki; Student's course wiki and personal notes), **pages** (title, kind, body, sections),
**revisions**, **links** (`[[Title]]`), **uploads**, **citations**, **lint**, **graph**.

Configured by the variant (`config.ts`):

- `spaces`: which scope kinds own a space and how layers stack (show over team today).
- `pageKinds`: `{ kind, requiredSections, linkRules, citationRules }` — today person, bit,
  topic, session, question, hub; Student would add concept, study-guide, question, lecture.
- `citationKinds`: today one, `source` (`@<sourceId>:<start>-<end>`); the syntax stays as
  wiki bodies write it now.

Host interface (`host.ts`):

```ts
export interface KnowledgeHost {
  /** Does this cited source/range exist and may the actor read it? For lint and save checks. */
  resolveSources(
    actor: Actor,
    refs: { sourceId: string; startSec: number; endSec?: number }[],
  ): Promise<{ ok: boolean; title?: string; durationSec?: number; reason?: string }[]>;
  /** Text under a cited range (for moments and lint "does the quote match"). */
  sourceText(actor: Actor, sourceId: string, startSec: number, endSec: number): Promise<string>;
  /** Facts the graph shows next to a page (appearances, talk time) — variant-defined. */
  entityFacts(actor: Actor, pageIds: string[]): Promise<Record<string, unknown>>;
}
```

Graph and `graph.export` move with knowledge; their session data (appearances, talk time)
comes from `entityFacts`, which AutoLogger implements from transcripts' speakers and events.

## Transcripts module

Phase 1 of transcripts v2 already reshapes it into runs, edits, read model and speakers.
After it merges, move it under `packages/transcripts` with (done: see "Step 3 as built"):

- Scope: a transcript belongs to a **source** (media's recording) placed on a scope's
  timeline (`session` in AutoLogger, `lecture` in Student) at an offset.
- Public ops: `transcript.*`, `speakers.*`.
- Host interface: `speakerPage(speakerId)` (link to a knowledge page, provided by the variant
  so transcripts never imports knowledge), `profileTerms(scope)` (vocabulary for the STT
  profile, which AutoLogger fills from show key terms and wiki titles).

## Media module

Recordings, uploads, YouTube import and playlists, waveform, comments, compilations. No host
needs beyond scopes. Extracted last, when the Student variant starts (it needs playlist and file
import on day one).

## Cross-module features live in the variant

`search`, `moments.search`, `moments.highlights` and dashboards join events, topics,
transcripts, comments and wiki. They stay in the variant and are built from **providers** each
module exposes:

```ts
interface MomentProvider {
  // transcripts: windows; knowledge: citation sentences; media: comment hotspots
  search(actor, scope, query, opts): Promise<{ sourceId; startSec; endSec; score; text; kind }[]>;
}
```

The variant ranks and merges them (today's blend logic moves here unchanged). Student composes
the same providers into its own "find in lectures" without AutoLogger's events.

## MCP and the web app

- Each variant serves its own MCP endpoint with the tools of the modules it mounts, its own
  server instructions and its own naming (AutoLogger keeps today's tool names so plugins don't
  break).
- Modules may ship React components (`src/web`) for their screens (wiki page view, transcript
  view); variants own routing, layout and the design system.
- Plugins/skills: module-level skills (generic wiki writing, transcript cleanup) and
  variant-level skills (AutoLogger knowledge-graph pipeline, Student study-guide builder).

## Enforcement

- Each module is an npm workspace with `exports` limited to `.`, `./contract`, `./schema` and its
  `./ops/*` registration entries; deep imports fail to resolve. Shared React views live in
  `packages/ui`, not in a module.
- Biome `noRestrictedImports` (or dependency-cruiser in CI) encodes the dependency rule.
- Each module's tests run against a **fake host**, which proves the host interface is enough.

## Migration plan

1. **Kernel** (`packages/kernel-pg`): move `core/*`, ids, errors, jobs runner, change log, bus,
   MCP/RPC dispatch. Generalize authz to scopes with AutoLogger's show/session resolver
   registered by `apps/autologger/server`; `changes.entity` becomes text with module-registered revert
   handlers; bus topics become scope topics (the WebSocket wire format stays). Wide but
   mechanical diff; no behaviour change. Postgres: tables move to `kernel` with
   `ALTER TABLE … SET SCHEMA` (generated migration).
2. **Knowledge** (`packages/knowledge`): wiki ops, graph, `wikiLinks.ts`/`knowledge.ts`
   contract, the five wiki tables (to `knowledge`), web wiki components. AutoLogger implements
   `KnowledgeHost`. Its own `CLAUDE.md` and `.claude/`. This is the template for the rest.
3. **Transcripts** (after transcripts-v2 phase 1 merges): as above.
4. **Media**: when the Student variant starts.
5. **Student variant**: `apps/study` composing kernel + media + transcripts + knowledge.

Each step is its own PR; tests pass at every step; MCP tool names unchanged throughout.

## Decided after review (2026-12-10)

- **Deployments:** each variant is its own deployment with its own database and users. Kernel
  _code_ is shared; kernel _data_ is not. No app column on teams/tokens. (Separate → shared later
  stays possible.)
- **Personal use:** every user gets a hidden one-person team at sign-up; solo UIs hide "team".
  Authorization keeps a single (team) path. Moving a course to a shared team is a team move.
- **Timing:** kernel extraction starts after transcripts-v2 phase 1 merges, on a clean main.
  Until then: review phase 1 and apps/stt, and refine the knowledge config and host interface.
- **Embeddings:** one kernel embedding client and text-hash cache (`kernel.text_vectors`) used
  by all modules. AutoLogger's transcript windows keep their own table; Study's wiki chunks and
  document sections live in `text_vectors` (each module cuts its own passages, title and
  heading trail in front). `EMBED_URL` points at Ollama today and may
  point at `apps/stt` `/v1/embed` later (a config change).

## Step 1 as built (kernel)

`packages/kernel-pg` exists; `apps/autologger/server` is the AutoLogger variant on top of it. What differs
from the plan above, and why:

- **Types come through declaration merging.** A variant augments `Register` (op inputs and
  outputs, db, bus messages, device) and `Names` (change entities, job kinds) in one file
  (`apps/autologger/server/src/kernel.ts`), and passes the runtime pieces to `configureKernel`. `Names` is
  separate from `Register` because the kernel tables' types use it and `Register.db` uses the
  tables. `OpName` is the variant's `opInputs` keys; contract still holds one `opInputs` map,
  which becomes a merge of module contracts once modules exist.
- **`changes.*` ops stay in the variant.** The kernel owns the log, the writer
  (`ctx.record`), the entity registry and the generic undo (`registerChangeEntity`,
  `revertChange`, `cancelsNewer`). Listing and the revert ops need AutoLogger's scopes (session,
  show, team) to authorize and its own enrichment (event times, transcript diffs, clock changes
  undone with their retimed events), so they live in `apps/autologger/server/src/ops/changes.ts` and
  dispatch to the kernel.
- **Scope ids in `changes` and `jobs` keep AutoLogger's columns** (`session_id`, `show_id`,
  `team_id`) as plain ids without foreign keys. Generic scope columns need a data migration and
  a rewrite of the change-list queries; that is a later step. `RecordChange` keeps those fields
  for the same reason. The delete ops (sessions, shows, teams) delete their rows, as the
  dropped cascade did. The `jobs_one_active_comment_fetch` partial index (an AutoLogger kind)
  also stays on the kernel table for now.
- **The worker loop, MCP server and RPC routes stay in `apps/autologger/server`.** The kernel has the
  generic dispatch (`executeOp`, `listOps`, `getOp`) and the queue mechanics with a claim
  policy hook (`useClaimPolicy`) and an announcer hook (`useJobAnnouncer`); tool naming, server
  instructions, the HTTP app and the job handlers are the variant's.
- **`Surface` still includes `companion`.** A device binding is variant-typed (`Register.device`).
- **The schema move** is two generated migrations: `0035_kernel_scope_ids` (create the schema,
  drop the four upward foreign keys) and `0036_kernel_schema` (`SET SCHEMA kernel` for 13 tables,
  plus re-pointing the module tables' foreign keys). drizzle-kit asks interactively whether each
  table was moved; the answers were "rename from public". Variant connections put `kernel` on
  their `search_path`, so existing raw SQL keeps working unqualified.
- **Embeddings:** the kernel has the HTTP client (`embed`, batching, normalization, dimensions
  check), `textHash`, `vectorLiteral`, `text_vectors` and the cache helpers `ensureTextVectors`,
  `textScores` and `embeddingModel`; instructions stay with the module that embeds.

## Step 2 as built (knowledge)

`packages/knowledge` holds the wiki and the knowledge graph; `apps/autologger/server/src/knowledge.ts` is
AutoLogger as its host. What differs from the plan above, and why:

- **Entry points.** `@nrvo/knowledge` (config, host types, loadKnowledge and helpers,
  cleanup, MomentProvider; registers nothing), `/contract` (web-safe, re-exported by
  `@autologger/contract`), `/schema` (tables — their names clash with contract functions such as
  `wikiCitations`), and `/ops/wiki` and `/ops/graph`, which register the ops when imported. The
  variant imports those two where `./wiki.ts` and `./graph.ts` used to be, so the MCP tool order
  is unchanged.
- **The host is wider than sketched** — the real code needed it:

  ```ts
  interface KnowledgeHost {
    teamSpaces(db, teamId): Promise<string[]>;            // every show of a team (link names)
    readableSpaces(ctx, teamId): Promise<string[]>;       // the shows the actor can read
    spaceTeam(db, spaceId): Promise<string | null>;
    space(ctx, spaceId): Promise<{ id; name; code } | null>;
    spaceSources(ctx, spaceIds): Promise<SourceInfo[]>;   // sessions of shows
    readableSources(ctx, teamId, ids): Promise<SourceInfo[]>;
    sourceEnds(ctx, teamId, ids): Promise<Map<string, number | null>>;  // citation clamping
    sourceRefs(ctx, teamId): Promise<Map<string, string | null>>;       // `@CODE-12:` refs
    sourceText(ctx, teamId, ranges): Promise<Map<number, string>>;      // lint: unheard links
    taggedMoments(ctx, sources, sourceIds): Promise<{ moments; untagged }>; // topics + events
    transcriptChanges?(db, sourceIds, since): Promise<SourceTranscriptChange[]>; // sourceChanges
    storage: KnowledgeStorage;                            // wiki body uploads
    publicUrl(): string;                                  // JSON-LD @base
  }
  ```

  The plan's `resolveSources` became `sourceEnds` + `readableSources`, and `entityFacts` became
  `taggedMoments` (the graph counts and exports topics and events itself; AutoLogger only says
  what they are). Every function takes plain ids, so the module could move out of process.
- **Access** uses kernel scopes, named in config (`scopes: { team, space, source }`):
  `requireSpace` = `requireScope('show')`, `requireSource` = `requireScope('session')` (its parent
  scope is its space). The team wiki uses `requireScope('team', 'read')` where it used
  `requireTeamRole('member')`: the same for every actor but a Companion device, which never calls
  wiki ops (they are web and MCP only).
- **MomentProvider is `loadKnowledge`.** moments.search does not take a list of ranked hits from
  each module: it ranks over the whole graph (pages, names, link resolution, citations). So the
  provider gives the variant the graph (`citationMoments.load`), and the variant ranks it with its
  own topics, events and transcript windows. moments.search and moments.highlights stay in
  `apps/autologger/server/src/ops/moments.ts`.
- **Page kinds are still one fixed list** (`WikiKind`, the op schema enums, the column's
  TypeScript enum). What the config supplies is each kind's **layout** (`layout`, checked by
  `layoutIssues`) and the scope kinds. Variant-defined kinds need op schemas built from config
  — a later step, when the Student variant exists to say what it needs (`packages/knowledge/recipes/add-page-kind.md`).
- **Columns keep AutoLogger's names** (`show_id`, `session_id`, also in `SourceInfo.showId`):
  renaming them is a data migration and an MCP wire change. A variant adds its own name for an
  op input field instead with `configureKernel`'s `inputAliases` (Study: `spaceId` → `showId`);
  the field keeps working and MCP tool schemas list both.
- **Foreign keys to shows and sessions are gone** (migration 0037). `deleteScopeRows` calls the
  module's `onSpacesDeleted` (delete a show's pages, revisions cascade inside the module) and
  `onSourcesDeleted` (clear `session_id` on recaps), as the cascades did; a test covers both.
  0038 moves the five tables with `SET SCHEMA knowledge` and re-points `speakers.wiki_page_id`.
- **The web UI did not move.** The wiki screens use apps/autologger/web's design system, RPC client, query
  hooks and router throughout; a module cannot import those. Moving them needs a shared UI
  package (`packages/ui`) first. `src/web` is not created yet.
- **Standalone typecheck**: a module's ops get typed inputs only from the variant's `Register`.
  `src/standalone.d.ts` augments `Register` with the module's own ops for `tsc -p
  packages/knowledge`; nothing imports it, so the variant's program never sees two augmentations.
- **`UserRef` moved to the kernel contract** (identity is kernel); `@autologger/contract`
  re-exports it.

### For the transcripts and media steps

- Split each op file into helpers (`src/<area>.ts`, side-effect free, root-exported) and
  `src/ops/<area>.ts` (defineOp). Root imports then never register ops out of order.
- Expect the host to be the size of the module's actual reads of variant tables, not the
  sketch: list every foreign table use first (`grep` the op file for the variant's tables) and
  give each a host function with the same SQL moved into the variant.
- Drop foreign keys to variant tables in a first migration, move tables in a second; the
  drizzle-kit rename prompt lists options as `~ <table> › <schema>.<table>` (no `public.`).
- Transcripts will need a host for session clocks and audio segments (media), and is itself a
  host for knowledge's `sourceText` and `taggedMoments`-style reads: wire module-to-module
  through the variant, never by import.

## Step 3 as built (transcripts)

`packages/transcripts` holds transcripts v2; `apps/autologger/server/src/transcripts.ts` is AutoLogger as
its host. What differs from the plan above, and why:

- **Entry points** as in knowledge: `@nrvo/transcripts` (core, runs, resolve, edits, lock,
  legacy migration, rules, imports, reads, cleanup, undo definitions, config and host types;
  registers nothing), `/contract` (op schemas and outputs, transcript entities, rules, key-term
  limits, TranscriptRun; re-exported by `@autologger/contract`), `/schema` (the eight tables),
  `/ops/transcript` (registers the ops) and `/schema/transcript-run.v1.json` (moved here from
  apps/autologger/contract; `npm run schema -w @nrvo/transcripts`).
- **Host** (`src/host.ts`), the module's real reads and writes outside its tables:

  ```ts
  interface TranscriptsHost {
    requireSource(ctx, sourceId, need: 'read' | 'write', lock?: 'share' | 'update'): Promise<SourceRef>;
    requireSpace(ctx, spaceId, need: 'read' | 'manage'): Promise<void>;
    requireTeamMember(ctx, teamId): Promise<void>;
    sourcesIn(ctx, where: { showId } | { teamId }): Promise<string[]>;      // find over a show/team
    sourceLabels(db, ids): Promise<Map<string, { title; show }>>;
    source(db, sourceId): Promise<{ showId; teamId } | null>;              // no access check
    recordingStarts(db, recordingIds): Promise<Map<string, number>>;       // audio segment offsets
    sourceStatus(ctx, sourceId): Promise<TranscriptStatus>;
    publishTranscript(ctx, sourceId): void;
    transcriptionSettings(db, spaceId): Promise<{ keyTerms; transcriptRules }>;
    setTranscriptionSettings(ctx, spaceId, next): Promise<void>;           // + show_changed
    prepareImport(ctx, source, recordingId | null): Promise<{ offsetSec; label }>;  // checks + audio change record
    importDone(ctx, sourceId, recordingId | null): Promise<TranscriptStatus>;
    embeddingTranscriptAt(db, sourceId): Promise<string | null | undefined>;
    setEmbeddingTranscriptAt(db, sourceId, at: string | null): Promise<void>;
  }
  ```

  The sketch's `speakerPage` and `profileTerms` are not there: nothing reads a speaker's wiki
  page yet (phase 3), and the transcriber's key terms are still read by the variant's worker
  (`transcriptionOptionsFor`). Voiceprints came in phase 3 without them (transcripts-v2.md,
  "Phase 3 as built"), and there are no `speakers.*` ops: names and voices are set with
  `transcript.edit` (`enrollVoice`), listed with `transcript.voices` and deleted with
  `transcript.forgetVoice`.
- **Access** goes through the host (it wraps `requireSession`/`requireShow`/`requireTeamRole`,
  including the session row lock `transcript.edit` takes), not kernel scopes directly: the
  module needs the source's space and team back, and the 'share' lock is a variant concern.
- **Undo**: `src/changes.ts` owns everything that touches the module's tables
  (`transcriptChangeEntities`, `undoRunSwitch`, `refuseIfEditedSince`, `rebuildTranscripts`);
  `apps/autologger/server/src/ops/changes.ts` spreads those definitions into its registry and adds the
  realtime messages. `show_transcription` (transcript.promote's and shows.update's undo) and `show_settings`
  (shows.update's) stay with shows: they restore show columns.
- **Foreign keys**: 0039 dropped the 11 to `sessions`, `audio_segments` and (from `speakers`)
  `knowledge.wiki_pages`; 0040 moved the eight tables (`SET SCHEMA` only — no foreign key was
  re-validated, unlike 0036). The variant now deletes transcript rows itself:
  `deleteSourceTranscripts` from `deleteScopeRows` (sessions, shows, teams) and
  `deleteRecordingTranscripts` wherever audio segments are deleted (media.delete, unfinished
  YouTube uploads, the media sweep). `speakers.wiki_page_id` is a plain id; nothing writes it
  yet, so nothing clears it when a page is deleted — add that with the first writer.
- **Reads by the variant.** The dashboards, the embed and transcribe jobs, the media sweep and
  the knowledge host (wiki lint's `sourceText`) read through `src/read.ts` (`sessionTurns`,
  `recordingTurns`, `talkTime`, `transcriptStats`, `rangeTexts`, `runBlobKeys`). Joins inside
  larger variant queries still name the module's tables read-only: full-text `search`
  (turns × sessions × shows ranking), `moments.search`, the embed job's staleness query,
  `sessions` (`imported` flag) and `media.embed` (which sessions have a transcript). Moving those
  behind functions would split one indexed query into several; revisit if the module goes out
  of process.
- **Deepgram** stays in the variant (`deepgramToRun` in `apps/autologger/server/src/media/deepgram.ts`):
  the module stores runs, it does not know transcribers. The migration CLI is
  `apps/autologger/server/src/transcript/migrate.ts` (it needs the variant's host and database).
- **Op order.** On main, `ops/transcript.ts` and `ops/media.ts` were evaluated after the rest
  (through their import graph), so the transcript and media tools came last. `ops/index.ts`
  now imports them last, explicitly; the host loads `ops/sessions.ts` lazily so importing it
  first does not reorder anything. `listOps('mcp'|'web'|'companion')` is identical to main's
  (198 entries: names, order, kinds, descriptions, surfaces).

### For the media step

- Media becomes the host-side owner of recordings: `recordingStarts`, `prepareImport` and
  `importDone` move from AutoLogger's transcripts host into media's exports, still wired by
  the variant (transcripts never imports media).
- `deleteRecordingTranscripts` call sites are exactly where media deletes audio segments; when
  media owns those deletes it should expose a "recordings deleted" hook the variant forwards.
- Check module evaluation order before and after (`listOps` diff): moving an op file into a
  package changes ESM evaluation order; make the order explicit in `ops/index.ts`.

## Step 4 as built (media)

`packages/media` holds recordings, YouTube download and sign-in, comments and compilations;
`apps/autologger/server/src/media.ts` is AutoLogger as its host. What differs from the plan above, and why:

- **Object storage moved to the kernel** (`@nrvo/kernel-pg/storage`: the S3 client, presign,
  multipart, get/put/delete/list, `configureStorage`). Every module stores objects (media
  recordings, transcript run blobs, wiki body uploads), so storage is infrastructure like jobs
  and embeddings, not media's. A separate entry point keeps it out of the kernel root and gives
  tests one specifier to mock (`vi.mock('@nrvo/kernel-pg/storage')`). **Key layout** stays with
  its owners: media's `keys.ts` (`recordingKeyFor`, `peaksKeyFor`, `compilationKeyFor`) and
  AutoLogger's `storageKeys.ts` (the `sessions/<id>/` and `shows/<id>/` prefixes its deletes and
  the sweep remove, wiki upload keys). Stored keys did not change. `UploadPart`/`UploadTarget`
  moved to the kernel contract (re-exported by `@autologger/contract`).
- **The module registers no ops, and the jobs stay in the variant.** Every media op and job also
  does AutoLogger things: `media.importPlaylist` creates sessions and episode numbers,
  `media.importYoutube`/`completeUpload` set a session's source and queue transcription,
  `compilations.create` logs a "Compilation" event in each session, `comments.list` ranks across
  sessions and shows (and checks wiki citations for `covered`) in single SQL joins, the
  `youtube_import`/`waveform`/`compile`/`youtube_comments` handlers update sessions and chain
  jobs, `media.delete` re-anchors transcripts. Moving them would mean host functions for most of
  AutoLogger, or splitting indexed joins (the step 2/3 lesson about moments and search). So the
  module owns the tables, the tools and the rules (`deleteRecordings`, clip resolution, cookie
  rotation, slots), and `apps/autologger/server/src/ops/{media,comments,compilations}.ts` and
  `worker/handlers.ts` call it. The op lists are byte-identical to main's (names, order, kinds,
  descriptions, surfaces, input JSON Schemas).
- **Host** (`src/host.ts`) is small because the ops stayed:

  ```ts
  interface MediaHost {
    spaceTeam(db, spaceId): Promise<string | null>;        // whose YouTube sign-in yt-dlp uses
    sourceVideos(db, sourceIds): Promise<SourceVideo[]>;   // clip resolution: space, title, video
    recordingsDeleted(db, recordingIds): Promise<void>;     // → deleteRecordingTranscripts
  }
  configureMedia(host, () => MediaSettings)               // yt-dlp/ffmpeg, read on each use
  ```

  Media took over the recording reads of `TranscriptsHost`: AutoLogger's `recordingStarts` is
  now media's `recordingStarts`. `prepareImport` and `importDone` stay in AutoLogger's
  transcripts host because they also check jobs and publish the session; they use media's table.
- **Recording deletes go through `deleteRecordings`**, which calls `host.recordingsDeleted`
  (AutoLogger forwards to `deleteRecordingTranscripts`). `media.delete`, unfinished YouTube
  uploads and the sweep use it; `deleteSourceMedia` / `deleteSpaceMedia` are called from
  `deleteScopeRows` for sessions, shows and teams.
- **Naming.** Media's concept is the **recording**; "source" (what a citation points at, what a
  recording is placed on) stays a host-level notion. Columns keep AutoLogger's names.
- **Foreign keys**: 0041 dropped the six to `sessions` and `shows` (audio segments, comments,
  anchors, fetches, vectors, compilations); 0042 moved the seven tables (`SET SCHEMA media`, no
  foreign key re-validated). Kept: to kernel `users`/`teams` and within the module.
- **Orphan rows (#452).** With steps 1–4 every module holds AutoLogger ids without foreign keys,
  so a write racing a delete can leave rows behind. `apps/autologger/server/src/worker/orphans.ts` runs in
  the media sweep: it finds ids of deleted sessions, shows and recordings still named by the
  kernel's jobs and changes (once an hour old), wiki pages, transcript and media rows, and
  removes them with the delete ops' own cleanup. `deleteSourceTranscripts` now takes each
  session's transcript lock first, so a transcribe or import commits before its rows are deleted.
  It runs in its own short transaction (the sweep's transaction only holds the sweep lock
  meanwhile), reads each table with a loose index scan (a recursive CTE hopping from one
  distinct id to the next through the column's index; migration 0043 adds the missing ones on
  `audio_segment_id` and `wiki_pages.show_id`/`session_id`), removes at most `ORPHAN_BATCH`
  ids of each kind per sweep, and logs the scan time. Recordings' transcript rows go through
  `removeRecordingTranscripts` (apps/autologger/server/src/media.ts), which re-anchors each live session as
  `media.delete` does — for every recording delete and for orphans. `deleteScopeRows` deletes in
  chunks of 1000 ids.
- **Closing the races, not only sweeping them.** Transcript write ops (`edit`, `replace`,
  `import`, `setActiveRun`) take `lockLiveTranscript`: the transcript lock, then a check that the
  session still exists (`not_found` if a delete committed while they waited). Knowledge's
  `requireSpace` for writes locks the show row (`KnowledgeHost.lockSpace`, `FOR KEY SHARE`), so
  `wiki.upsert`/`wiki.move` and `shows.delete` serialize. `wiki.lint` reports `goneSessions`:
  pages linked to a session that no longer exists.
- **Boundary smell, kept on purpose:** `packages/media/src/keys.ts` hard-codes AutoLogger's
  `sessions/<id>/` and `shows/<id>/` key prefixes, so existing objects keep byte-identical keys.
  A second variant with another layout would pass the prefix through `MediaHost` instead.
- **Not moved**: `transcript_windows` and `session_embeddings` (the embed job's state, AutoLogger's
  search by meaning) and `jobMessages`/`jobs.ts` (AutoLogger's job kinds and messages).

### For a document-sources module

A research or Student variant wants papers and posts beside recordings. As a sibling module
(`packages/documents`), not a kind of recording:

- **Its own tables and key layout**: documents (URL, title, authors, published date, license,
  fetched content hash), their text in sections with character offsets, and the stored original
  (PDF/HTML) under the variant's source prefix through `@nrvo/kernel-pg/storage`.
- **From the host**: the same three shapes as media — which space and team a source belongs to,
  access via kernel scopes, and a "documents deleted" hook the variant forwards.
- **Knowledge citations** need a second citation kind: today a citation is a time range of a
  session (`@<sessionId>:<start>-<end>`). A document citation is a character or section range
  (e.g. `@<documentId>#<section>:<from>-<to>`). Knowledge's `citationKinds` config and
  `KnowledgeHost.sourceText`/`sourceEnds` already take plain source ids; they need a range type
  that is not seconds, and lint must ask the host which kind a source is.
- **Transcripts** do not apply to text documents. A variant that treats a talk's slides and its
  recording as one source links them in the variant, not by making documents a recording.
- **Search by meaning** reuses the kernel embedding client; the variant decides how document
  chunks rank against transcript windows (moments stay variant-owned).

## Variant extensions (Study, 2026-12-10)

A module can carry features only one variant uses, switched on by that variant's config, as long
as the other variants' op catalog and outputs stay byte-identical: the knowledge module's Study
extensions (doc citations, claims, skill/agent pages, gates, export) are the first. Rules that
kept AutoLogger unchanged: build op input schemas from config with a function that returns the
existing catalog object for the existing config (`knowledgeOpInputsFor`); put the variant-only
ops in their own file the other variant never imports (`ops/study.ts`); add output under one
optional key (`wiki.lint` → `study`) and description text only when on; prefer sibling tables
to widening columns other variants read. Details: study-variant.md, "Knowledge additions as
built".

## Open questions

- ~~Rename `apps/server` + `apps/web`?~~ Decided 2026-12-10: each app owns one folder. AutoLogger is
  `apps/autologger/{server,web,contract,companion,importer}`, like `apps/study`, and platform code
  moved to `packages/` (`docs/developers/new-app.md`).
