# @nrvo/knowledge — working notes for agents

The knowledge module: wiki pages in layers (a space's wiki and its team's shared wiki),
revisions, `[[links]]`, body uploads, citations of source time ranges, lint, and the knowledge
graph built from them. Design: `docs/developers/platform-modules.md` (step 2). It is the template
for the transcripts and media modules, so keep its shape.

## Recipes

- Read [recipes/add-page-kind.md](recipes/add-page-kind.md) when adding a page kind or changing a
  kind's fixed `##` sections.
- Read [recipes/change-citation-syntax.md](recipes/change-citation-syntax.md) when adding a
  citation form or kind, or changing how citations parse, index, clamp, re-anchor or lint.
- Read [recipes/add-gate.md](recipes/add-gate.md) when changing what must be true before
  `knowledge.export` ships a skill or agent page (Study).
- Read [recipes/host-and-ops.md](recipes/host-and-ops.md) when you need a new host function, a new
  `wiki.*` op, or new columns or tables.

Whatever you change, finish with the plugin sync below.

## Communities, themes and search (Study)

Three features read the wiki as a whole rather than page by page:

- **Communities** (`src/communities.ts`, op `wiki.communities` in `src/ops/study.ts`):
  `detectCommunities` groups a space's pages by their links and shared sources (Louvain, then a
  connected-parts split; pure and deterministic). The `study:survey` skill reads a space community
  by community.
- **Themes**: one `theme` page per community (`themeKind` in `src/config.ts`), a summary of the
  community's claims written by the study plugin's `theme-writer` agent, so whole-space
  questions read one page instead of every claim.
- **Search by meaning** (`src/meaning.ts`, op `wiki.search` in `src/ops/search.ts`): page
  sections and chunks are embedded (title and heading trail in front) into the kernel's
  `text_vectors`; `meaningRank` ranks pages with their best section and `embedWikiBacklog` fills
  vectors for pages that have none. Study only; AutoLogger's own `search` covers its wiki.

## Plugin sync (every change)

When agents write the changed format (page sections, citations, ops, gates), update the plugins
that teach it in the same PR:

- AutoLogger: `plugins/autologger/references/wiki-conventions.md` and the skills that write pages
  (`show-wiki`, `knowledge-graph`).
- Study: `plugins/study/skills/research-wiki` (`pages.md`, `skills.md`, `verify.md`) and
  `plugins/study/skills/survey`, and the agents that write or read pages:
  `plugins/study/agents/source-reader.md`, `synthesizer.md`, `theme-writer.md`,
  `community-reader.md` and `skill-builder.md`.

## Vocabulary

- **Space**: what a wiki belongs to (AutoLogger: a show). **Source**: a recording pages cite by
  time range (AutoLogger: a session). **Team**: owns the shared wiki. All three are kernel scope
  kinds the variant registers; `config.ts` names them (`scopes`).
- Columns and wire fields keep AutoLogger's names (`showId`, `sessionId`) — renaming them needs a
  data migration and would break MCP clients. Write new code and comments in space/source terms.

## Layout

```
src/contract/   wire types, op schemas (knowledgeOpInputs), page/citation parsing — web-safe,
                zod only; @autologger/contract re-exports it
src/schema.ts   nine tables (five core, four for Study's extensions), pgSchema('knowledge'); FKs point down only (kernel tables)
src/host.ts     KnowledgeHost: everything the module needs from its variant
src/config.ts   configureKnowledge(host, config): scope kinds, page layouts, labels
src/wiki.ts     layers, names and link resolution, link/citation indexes, page reads
src/graph.ts    loadKnowledge (the graph of a space or team) and entity helpers
src/moments.ts  MomentProvider: what the variant's moment search builds on
src/meaning.ts  search by meaning: page sections and chunks (title + heading trail in front),
                vectors in the kernel's text_vectors, meaningRank (wiki.search), embedWikiBacklog
src/sourceChanges.ts  pageSourceChanges: what a page's cited sources changed since its last save
                (wiki.get / wiki.list sourcesChanged), from the citation indexes and the host's
                transcriptChanges / documentStates
src/communities.ts  detectCommunities: Louvain plus a connected-parts split, pure (wiki.communities)
src/cleanup.ts  onSpacesDeleted / onSourcesDeleted (the variant calls them on delete)
src/ops/        wiki.ts, graph.ts, study.ts (Study only), search.ts (wiki.search: ranked pages
                with their best section; Study only, AutoLogger's own `search` covers its wiki)
                — defineOp; registered by importing `@nrvo/knowledge/ops/wiki` / `/ops/graph` /
                `/ops/study` / `/ops/search`
src/workers/    the Workers copy (below)

Pure files both copies import (no database, no kernel-pg): hostTypes.ts, names (in workers/),
sections.ts (page sections and chunks), searchThemes.ts (wiki.search's theme placement),
wikiText.ts (excerpts, matching lines), lintNarrow.ts, studyText.ts (Study ops' descriptions
and limits), studyCommunities.ts (wiki.communities' computation), communities.ts.
```

The package root (`@nrvo/knowledge`) registers nothing on import; tables are at
`@nrvo/knowledge/schema`.

## The Workers copy (`src/workers`, `@nrvo/knowledge/workers`)

The same ops on SQLite Durable Objects (`@nrvo/kernel`), for Study on Workers. Biome keeps every
Postgres file out of it; it may import the pure files above, never `src/wiki.ts`, `src/ops/*`
or `@nrvo/kernel-pg`. Change an op's behaviour in both copies, or move the shared part into a
pure file first.

- **Objects.** A space's wiki lives in its space object; the team wiki in the team's object.
  Page ids name their object (`newPageId`, `pageHome`). One object never reads another's tables.
- **The team index.** Every space page write sends the page's names, links and citations to the
  team object (`IndexMessage` through the host's `sendToTeam`, the app's outbox; applied by
  `wiki.applyIndex`, idempotent; `graph.resend` rebuilds a space's part).
- **Reaching the team only in `prepare`.** An op that needs the team (link resolution, backlinks,
  the team half of `wiki.search` and `wiki.lint`) asks once in `prepare` (`prepareTeamView`,
  `TeamViewQuery` → `TeamView`, served by `teamViewHere` in the team object); `run` is one
  transaction and awaits only its own db. A team object that does not answer gives an empty
  view marked unreachable: the op goes on with its own wiki.
- **`wiki.move`** (`move.ts`): the moved page gets a new id in its destination (the one catalog
  difference from Postgres). `prepare` asks the destination (`wiki.moveCheck`, host
  `wikiSystem`); `run` soft-deletes the page and sends `wiki.moveIn` (host `sendWiki`, the
  outbox). Undo is the source's change entry (`wiki_move`), which sends `wiki.moveUndo`; a move
  out of the team wiki (whose change log no op lists) is undone from the destination space's
  entry (`wiki_move_in`), which sends `wiki.moveBack`. A copy edited since is never removed.
- **Search** (`search.ts`, `wikiSearch.ts`): FTS5 tables over pages, sections and claims
  (`fts.sql`, `sectionsFts.sql`, `claimsFts.sql`, copied into the app's custom migrations);
  `indexWikiLinks` keeps the sections table. By words only until `services/embed` (byMeaning
  is false).
- Tests: the app's (`workers/study/src/wiki*.test.ts`), in the Workers pool.

## Rules

- **Import only `@nrvo/kernel-pg` (the Workers copy: `@nrvo/kernel`), your own files and
  libraries.** Never `apps/*`, `@autologger/contract` or another module (Biome
  `noRestrictedImports` enforces it).
- **Anything outside the module's tables goes through `knowledgeHost()`**: spaces, sources, audio
  ends, transcript text, topics/events, object storage, the public URL. Host functions take
  plain ids and return plain values (process-ready). Need something new? Add a host function,
  implement it in the variant (`apps/autologger/server/src/knowledge.ts`), and add it to the fake host test.
- **Authorize with kernel scopes**: `requireSpace`, `requireSource`, `requireTeamMember`,
  `requireLayer` in `src/wiki.ts` (they call `requireScope` with the configured kinds). Missing
  access answers `not_found`.
- **Writes**: `ctx.record({ entity: 'wiki_page', … })` with before/after snapshots; the variant
  registers `wikiPageChangeEntity` for undo (soft delete + link reindex).
- **Op descriptions are agent documentation** (units, id sources, side effects). MCP tool names
  are a public API: never rename an op.
- Erasable TypeScript only; relative imports end in `.ts`.
- Schema changes: edit `src/schema.ts`, then `npx drizzle-kit generate` in `apps/autologger/server` and `apps/study/server`
  (each app owns its migrations folder). Moving tables between schemas prompts interactively
  ("renamed from public"); never edit generated migrations.

## Variant extensions (Study)

`configureKnowledge(host, { kinds, layout, extensions, descriptions })` turns on the research variant's
features: `@doc:` quote citations (`wiki_doc_citations`), `## Claims` (`wiki_claims`,
`[[Page#claim-N]]`), theme pages matched to `wiki.communities` communities (`themeKind`), skill/agent pages with app-side checks, agent-side gate results
(`wiki_gate_results`), approvals (`wiki_approvals`) and `knowledge.export`. Design and as-built:
`apps/study/docs/study-variant.md` ("Knowledge additions as built").

- **Op descriptions per variant.** A new module-wide `wiki.*` op is registered as
  `variantDescribed(defineOp({...}))` so a variant's `descriptions` override can replace its text;
  write the module's description in AutoLogger's words and add Study's to
  `apps/study/server/src/knowledgeDescriptions.ts`. Study-only ops in `src/ops/study.ts`
  (`wiki.claims`, `wiki.communities`) are written in Study's words and need no override.
- **AutoLogger leaves them off and must not change.** Study's extensions never reach its op
  catalog (`knowledgeOpInputs`), descriptions, `wiki.lint` output or parsing: those change only
  for module-wide features meant for both apps (as optional inputs or fields, e.g. `wiki.get`
  `section`), never as a side effect of a Study one. Gate Study behaviour on
  `knowledgeExtensions()` (null when off), add output only under `wiki.lint`'s `study` key, keep
  Study ops in `src/ops/study.ts` or another opt-in file such as `src/ops/search.ts` with its
  inputs outside `knowledgeOpInputs` (`wikiSearchOpInputs`); AutoLogger never imports them.
  `apps/autologger/server/src/test/knowledgeStudyOff.test.ts` guards this; diff `listOps` against main for any change here.
- Parsing and the app-side checks are pure (`src/contract/study.ts`); indexes, lint, gate
  currency and the export tree are in `src/study.ts`; documents are reached only through the
  optional host functions `docAnchors`, `pushExport`, `enqueueExport`.

## Testing

Every change: `npm test -w @nrvo/knowledge`, `npm test -w @autologger/server` (including
`knowledgeStudyOff.test.ts`) and `npm test -w @nrvo/study-server`, on your own `TEST_DATABASE_URL`
(a feature lead's stack provides `test_database_url`); `packages/ui` wiki tests
(`npm test -w @nrvo/ui`) when parsing moved. For any op or description change, diff the MCP tool
list (`listOps`) against `main`: AutoLogger's must not move.

- `npm test -w @nrvo/knowledge`: parsing (contract) and the module against a **fake host**
  (`src/host.test.ts`, a course/lecture variant); the Study extension tests in the same run need
  Postgres (below).
- The ops run against real Postgres in `apps/autologger/server/src/test` (wiki, teamWiki, graph, kg*,
  scopeRows): use your own test database (`TEST_DATABASE_URL`).
- The Study extensions run against real Postgres here too (`src/study.ops.test.ts`, harness
  `test/db.ts`: AutoLogger's migrations as SQL, a fake course variant, a local bare git repo for
  export). Same `TEST_DATABASE_URL` rule.
