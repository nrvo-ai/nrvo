# @nrvo/documents — working notes for agents

The documents module: a space's **allowlist** of trusted sources (domains and feeds), its
**documents** (proposed → approved/rejected by a human; approved → withdrawn), dated **snapshots** of their extracted
text cut into **sections**, **feed items**, and **quote anchors** that let citations survive
re-fetches. Designs: `apps/study/docs/study-variant.md` (why, and "Documents as built") and
`docs/developers/platform-modules.md` (the module boundary). Same shape as `packages/transcripts`.

AutoLogger does not use this module; the Study app (`apps/study`) does (`apps/study/server/src/hosts.ts`,
`worker.ts`), and so does Study on Workers (`workers/study`) through the Workers copy below.

## Two platforms

- **Postgres** (`src/*.ts` outside `workers/` and `service/`): what `apps/study` runs.
- **Workers copy** (`src/workers/`, `@nrvo/documents/workers`): the same ops (names, inputs,
  outputs, descriptions, rules) on a Durable Object's SQLite, imported by `workers/study` only.
  It imports `@nrvo/kernel` (never kernel-pg, host-node or `@nrvo/host`), its own files, the
  contract and `src/service/`. `schema.ts` (SQLite tables, ms timestamps, JSON authors), `fts.sql`
  (an FTS5 table keyed on `section_id`, kept by triggers; Study's space migrations include it as
  a custom migration), `fts.ts` (websearch syntax → FTS5 MATCH, every term quoted), `ops.ts` (the
  public ops), `jobs.ts` (internal ops the Workflows call: `documents.jobPlan/jobFetched/
  jobExtracted/jobFailed`, `sources.jobPlan/jobPolled/sweep`), `host.ts`
  (`DocumentsWorkerHost`, which the Worker implements). `urls.ts` is a copy of `src/urls.ts`
  (`copies.test.ts` keeps them equal); `anchors.ts` and `documents.ts` are ported copies. Snapshot
  text lives in parts (`doc_snapshot_texts`, 500 000 characters each) under SQLite's 2 MB value
  limit; inserts are batched under its 100 bound parameters. No search by meaning yet (2a-4).
  The Workers side typechecks in `workers/study` (this package's tsconfig excludes it).
- **`src/service/`** (`@nrvo/documents/service`): the wire contract of `services/fetch` (types,
  `signRequest` / `verifyRequest`: HMAC-SHA256 over method, path, timestamp and body hash, 5
  minutes of skew), pure WebCrypto, used by both the service and the Worker. `services/fetch` runs
  this package's `net.ts`, `robots.ts`, `extractRun.ts` and `feeds.ts`: on Workers, fetched bytes
  are only ever parsed there. A change to either side of the contract changes both in one commit.

## Recipes

- Read [recipes/add-extractor.md](recipes/add-extractor.md) when bytes become wrong or missing text
  or sections: a new content type, a site extractor, better PDF headings, licence detection.
- Read [recipes/add-feed-kind.md](recipes/add-feed-kind.md) when a space must watch a new kind of
  allowlist source (a feed format or search API that yields documents).
- Host needs (spaces, access, realtime, jobs, storage keys, approval policy): add to
  `DocumentsHost` (`src/host.ts`) and implement it in Study (`apps/study/server/src`).
- Tables: edit `src/schema.ts`, then generate in `packages/documents` (`docs/developers/recipes/schema-change.md`).
- Ops (`src/ops/documents.ts`): `docs/developers/recipes/add-op.md` for the shape. Approve, reject and
  `sources.save` stay web-only with `manage`; agents may only propose.
- Wiki pages and `@doc` citation syntax belong to `packages/knowledge`; running Study locally is
  `nrvo-dev:stack`.

## Vocabulary

- **Space**: where documents are collected (a Study course or research topic); belongs to a
  team; resolved by the host. **Source**: an allowlist entry (`domain`, `rss`, `atom`,
  `arxiv_query`, `changelog`) with a trust tier (`primary`, `reputable`, `community`).
- **Snapshot**: one fetch whose bytes changed (sha256); raw bytes in object storage, extracted
  text in `doc_snapshots.text`, sections are character ranges of it (`doc_sections`, with their
  text copied for search, with the heading trail and document title as search context). A
  section over 3000 characters is split into **parts** ("2.1", "2.1~2"…; `src/sections.ts`):
  anchors and diffs treat parts as one section. **Selector**: W3C TextQuoteSelector + section
  path + snapshot id.

## Layout

```
src/contract/   op schemas (documentOpInputs) and wire types — zod only, web-safe
src/schema.ts   six tables, pgSchema('documents'); no FKs leave the schema
drizzle/        the module's OWN migrations (drizzle.config.ts here); src/migrate.ts applies them
src/host.ts     DocumentsHost: spaces/access, realtime, job queue (and its active jobs), storage keys,
                approval policy
src/config.ts   configureDocuments(host, settings)
src/net.ts      guardedFetch: SSRF guard, redirects, limits, conditional requests
src/robots.ts   robots.txt (RFC 9309), cached per origin
src/urls.ts     URL/domain normalization, `domain` entries (domain, *.domain, domain/path) and
                how a URL matches them (entryScope), arXiv URL shapes
src/extract.ts  HTML (Readability + linkedom; the page's content root when Readability keeps
                too little), PDF (unpdf), plain text → text + sections, with input/output caps
                (ExtractLimits, preflightHtml)
src/extractRun.ts extractIsolated: extraction in a worker thread (extractWorker.ts) with a
                timeout and a heap cap
src/rateLimit.ts waitForHostSlot: per-host request spacing across processes (the arXiv API)
src/feeds.ts    RSS / Atom / arXiv API parsing (fast-xml-parser)
src/sections.ts basePath / PART_SEPARATOR: a long section's parts (pure, no deps)
src/anchors.ts  findQuote / makeSelector (pure), resolveQuote / reanchor (db)
src/jobs.ts     runDocFetch / runDocExtract / runFeedPoll / dueFeeds — the variant's worker calls them
src/meaning.ts  search by meaning: sections embedded (title + heading trail in front) into the
                kernel's text_vectors at extraction and by embedDocSections' backlog pass
src/documents.ts helpers (no side effects);  src/ops/documents.ts  documents.* and sources.* ops
src/changes.ts  documentChangeEntities for the variant to register
```

The package root registers nothing; ops register when the variant imports
`@nrvo/documents/ops/documents`.

## Rules

- **Import only `@nrvo/kernel-pg`, your own files and libraries** (Biome enforces it). Never
  `apps/*`, `@autologger/contract` or another module.
- **Every outbound request goes through `guardedFetch`** with the space's allowlist as
  `allowHost` and robots.txt checked in `onHop` (every hop, redirects included; jobs.ts
  `policyFor`). Document fetches may reach `domain` entries and the document's own host only —
  never feed hosts. Never use `fetch()` or `http.request` directly, never re-enable keep-alive
  agents (a pooled socket skips the address check), never relax `isPublicAddress` outside tests.
  Any port on an allowed host is allowed (by design).
- **Fetched bytes are hostile.** Extraction runs through `extractIsolated` (worker thread,
  timeout, heap cap) with `ExtractLimits`; never call a parser on fetched bytes in the job
  worker's own thread, and never raise a limit without a test of the pathological case.
- **The arXiv API** goes through `waitForHostSlot` (≥ 3 s apart across all workers); it is the
  only robots.txt exemption.
- **Only approved documents are fetched.** Agents (MCP) may propose; approve/reject/withdraw and
  `sources.save` are web-only and need `manage`. Keep it that way: the allowlist is the human's
  trust decision.
- **Copyright**: snapshots are private to the space. Nothing here serves snapshot text publicly;
  exports (knowledge module) carry short quotes only.
- **Writes are change-logged** (`ctx.record`, entities `document`, `document_triage`, `doc_source`; the space id goes
  in `showId`). Jobs write without the change log (fetch results are source data, like
  transcripts' runs).
- Erasable TypeScript only; relative imports end in `.ts`.
- Schema changes: edit `src/schema.ts`, then `npx drizzle-kit generate` **in packages/documents**
  (not apps/autologger/server); never edit generated migrations. Changing a generated column's
  expression drops and re-adds the column (and its GIN index): add any new columns it reads in an
  earlier migration, and re-create the index in a custom one (see 0003–0005).
- Section paths are part of citations: never renumber existing snapshots' sections. A change to
  how sections are cut bumps `EXTRACTOR_VERSION` and applies to new extractions only.

## Testing

- `npm test -w @nrvo/documents`. Pure tests need nothing; `src/ops.test.ts` needs Postgres
  (`TEST_DATABASE_URL`, your own database — it applies apps/autologger/server's migration SQL for the kernel
  tables, then this module's). No internet: `test/server.ts` is a local fixture server reached
  through a fake resolver (`*.test` → 127.0.0.1) with `fixtureOnly` as the address rule.
- `npm run smoke -w @nrvo/documents -- <scratch db url>`: opt-in live fetch of a few real
  public pages (not in CI). Keep request volume tiny.
