# Plan 2a-3: Study's documents on Workers, and `services/fetch` — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Study on Workers gets the documents module (the allowlist, documents, snapshots and sections, feeds, `spaces.resolveProposal`), with fetching, extraction and feed polls done by a new Docker service, `services/fetch`, and run as Workflows. The web app shows documents and sources.

**Architecture:**

- **Module copy.** A Workers copy of the documents module lives in `packages/documents/src/workers/` (`@nrvo/documents/workers`): SQLite tables, the same 14 ops with the same names, inputs, outputs and descriptions, and FTS5 keyword search. Study's `SpaceObject` hosts it.
- **What a Worker can't do safely.** DNS-checked fetching, robots.txt, extraction in a worker thread and feed parsing run in `services/fetch`. That is a Node HTTP service reusing the module's own `net.ts`, `robots.ts`, `extractRun.ts` and `feeds.ts`, called through HMAC-signed requests.
- **Background work.** Jobs are rows in the space's `jobs` table. Each job is started through the space's outbox as a Workflow (`DocFetchFlow`, `FeedPollFlow`). A scheduled Workflow (`FeedSweepFlow`, every 15 minutes) polls feeds that are due. Raw bytes go to R2.

**Tech Stack:**

- Cloudflare Workers, SQLite Durable Objects (FTS5), Workflows (including a cron schedule) and R2 on open-compute.
- `@nrvo/kernel` and `@nrvo/host`, Drizzle (sqlite), zod 4.
- Node 24 `node:http` for the service.
- vitest: the Workers pool for the Worker; node for the module's pure code and the service.

**Spec:** `docs/superpowers/specs/2026-12-14-plan-2a-study-on-workers-design.md`, part 3: the documents half and `services/fetch`. This is the second of three plans: 2a-2 the Worker (merged, #644), 2a-3 this one, 2a-4 wiki, search by meaning and export. The parent spec is `docs/superpowers/specs/2026-12-14-nrvo-on-open-compute-design.md`.

## Global Constraints

- **The op catalog is the contract.** Each ported op keeps the same name, input schema, output shape, description, surfaces and authorization as Postgres Study. `src/catalog.test.ts` compares it with the snapshot of Postgres Study's registry.
- **Approve, reject, withdraw, `sources.save` and `spaces.resolveProposal` stay web-only**, with `manage`. Agents may only propose.
- **Only approved documents are fetched.** Each fetch is checked against the space's allowlist and robots.txt on every hop, redirects included. A document fetch reaches the `domain` entries and the document's own host, never feed hosts.
- **Fetched bytes are hostile.** They are parsed only inside `services/fetch`: extraction in `extractIsolated` (worker thread, timeout, heap cap), and feeds in the service process. The Worker never parses fetched bytes.
- **The arXiv API is spaced at least 3 s apart**, across the service process.
- **Writes by ops are change-logged** (entities `document`, `document_triage`, `doc_source`). Job writes are not.
- **Section paths are never renumbered.** `EXTRACTOR_VERSION` stays `documents/2`.
- **Nothing new imports `@nrvo/kernel-pg` or `@nrvo/host-node`.** Workers never import each other.
- **Postgres Study's and AutoLogger's catalogs and suites stay byte-identical.** `git diff main -- apps/study/server apps/autologger` stays empty, apart from `apps/study/web`.
- **Erasable TypeScript only; relative imports end in `.ts`.** Biome passes.
- **Recordings stay out** (2b). Search by meaning, the wiki and the export stay out (2a-4): `documents.find` answers `byMeaning: false` and its description is unchanged.

## Review Focus

1. **The fetch service is down or slow.** The job ends `failed` with a readable error after its retries, and the document shows `fetchError`. It never stays `running` for good.
2. **A document is rejected or withdrawn while its fetch runs.** No snapshot is added, and the job ends `done` with "no longer approved".
3. **The same `job.start` outbox message is delivered twice** (a crash after `create`). There is still exactly one Workflow per job (instance id = job id; "already exists" counts as delivered).
4. **A search query full of FTS5 syntax** (`NEAR(`, `*`, `^`, `col:`, unbalanced quotes, only `-words`). It answers hits or none, never `internal`.
5. **A signed request that is replayed after 5 minutes, or has its body changed,** is refused by the service with 401.

Each of these has a test in its owning task.

---

## File map

```
packages/kernel/src/text.ts                 copy of kernel-pg text.ts (normTokens, distance, diffTokens)
packages/documents/src/service/             the fetch service's wire contract: pure, Node and Workers
  contract.ts                               request/response types, error codes
  sign.ts                                   signRequest / verifyRequest (HMAC-SHA256, WebCrypto)
packages/documents/src/workers/             the Workers copy (imports @nrvo/kernel, never kernel-pg)
  urls.ts, anchors.ts, documents.ts         copies of the Postgres files on SQLite / @nrvo/kernel
  fts.ts                                    websearch syntax → FTS5 MATCH; relaxed query
  schema.ts                                 doc_sources, documents, doc_snapshots, doc_sections, feed_items
  fts.sql                                   the FTS5 table and its triggers (one custom migration)
  host.ts, config.ts                        DocumentsWorkerHost, configureDocumentsWorkers
  changes.ts                                change entities for registerChangeEntity
  ops.ts                                    the 14 public ops (descriptions verbatim)
  jobs.ts                                   internal ops the Workflows call (plan, record, fail)
  index.ts                                  exports
services/fetch/                             @nrvo/fetch-service: Node HTTP, Dockerfile
  src/server.ts, src/main.ts, src/spacing.ts, src/*.test.ts, CLAUDE.md, README.md
workers/study/src/
  documents.ts                              Study as host of the Workers copy (+ agent approval rule)
  ops/spaces.ts                             + spaces.resolveProposal
  fetchService.ts                           FetchService interface, HTTP client, test hook
  flows/docFetch.ts, flows/feedPoll.ts, flows/feedSweep.ts
  objects/space.ts                          deliver('job.start'), jobStep(), pollDueFeeds()
  documents.test.ts, jobs.test.ts, flows/flows.test.ts
```

---

### Task 1: The pure layer — text helpers, URL and anchor copies, FTS query, and the service contract

**Files:**

- Create:
  - `packages/kernel/src/text.ts`: a verbatim copy of `packages/kernel-pg/src/text.ts`. Export it from `src/index.ts`.
  - `packages/documents/src/workers/urls.ts`: a copy of `../urls.ts` with `badRequest` from `@nrvo/kernel`.
  - `packages/documents/src/workers/fts.ts`.
  - `packages/documents/src/service/contract.ts` and `packages/documents/src/service/sign.ts`.
- Test:
  - `packages/kernel/test/text.test.ts`.
  - `packages/documents/src/workers/fts.test.ts`, `packages/documents/src/workers/copies.test.ts` and `packages/documents/src/service/sign.test.ts`. These are node vitest and need no Postgres.
- Modify:
  - `packages/documents/package.json`: add `@nrvo/kernel` as a dependency. Add the exports `./workers`, `./workers/urls`, `./service`, `./net`, `./robots`, `./extractRun` and `./feeds`.
  - `biome.json`: a new override for `packages/documents/src/workers/**` and `packages/documents/src/service/**`. It forbids `@nrvo/kernel-pg`, `@nrvo/host-node` and `@nrvo/host`, and the patterns `../schema.ts`, `../documents.ts`, `../anchors.ts`, `../jobs.ts`, `../net.ts`, `../urls.ts`, `../meaning.ts`, `../config.ts` and `../ops/**`. Message: "The Workers copy imports @nrvo/kernel and the module's pure files (contract/, sections.ts, service/), never the Postgres files."

**Interfaces:**

- Produces:
  - `@nrvo/kernel`: `normTokens(text): string[]`, `distance(a, b): number` and `diffTokens(a, b): Hunk[]`.
  - `workers/urls.ts`: the same exports as `urls.ts`.
  - `workers/fts.ts`:
    - `toFtsQuery(websearch: string): string | null` (null: nothing to search for).
    - `relaxedFtsQuery(websearch: string): { match: string; words: string[] } | null` (null: fewer than 2 words).
    - `STOP_WORDS: ReadonlySet<string>` (the Snowball English list Postgres's `english` configuration drops).
  - `service/contract.ts`:
    - `FetchRequest { url: string; candidates?: string[]; allowHosts: string[]; robotsExemptHosts?: string[]; accept: string[]; etag?: string | null; lastModified?: string | null }`.
    - `FetchedMeta { finalUrl: string; contentType: string; etag: string | null; lastModified: string | null; sizeBytes: number; sha256: string }`.
    - `ExtractResult` (= the module's `Extracted` plus `extractor: string`).
    - `FeedRequest { url: string; kind: 'rss' | 'atom' | 'arxiv_query' | 'changelog'; allowHosts: string[]; etag?: string | null; lastModified?: string | null; maxItems: number }`.
    - `FeedResult = { unchanged: true } | { unchanged: false; items: FeedItem[]; etag: string | null; lastModified: string | null }`.
    - `ServiceError { code: string; message: string; permanent: boolean }`.
    - `FETCH_META_HEADER = 'x-fetch-meta'`.
  - `service/sign.ts`:
    - `signRequest(secret: string, method: string, path: string, body: Uint8Array, nowMs?: number): Promise<{ 'x-nrvo-ts': string; 'x-nrvo-sig': string }>`.
    - `verifyRequest(secret, method, path, body, headers: Headers, nowMs?): Promise<boolean>`.
    - The signature is hex HMAC-SHA256 over `${method}\n${path}\n${ts}\n${sha256hex(body)}`. The skew allowed is `SIGN_SKEW_MS = 300_000`. Compare in constant time.

- [ ] **Step 1: Write the failing tests**

```ts
// fts.test.ts
it('ANDs words, keeps phrases, drops stop words', () =>
  expect(toFtsQuery('the prompt "cache pricing"')).toBe('"prompt" AND "cache pricing"'));
it('turns -word into NOT and OR into OR', () =>
  expect(toFtsQuery('caching OR batching -beta')).toBe('("caching" OR "batching") NOT "beta"'));
it.each(['NEAR(a b)', 'a*', '^start', 'col:x', '"unbalanced', '-only -excluded', '', '   '])(
  'never emits FTS5 syntax from %j', (q) => {
    const m = toFtsQuery(q);
    expect(m === null || /^(\(?"[^"]+"( (AND|OR|NOT) \(?"[^"]+"\)?)*\)?)$/.test(m)).toBe(true);
  });
it('relaxed: words ORed, at least two', () => {
  expect(relaxedFtsQuery('prompt cache pricing')).toEqual({
    match: '"prompt" OR "cache" OR "pricing"', words: ['prompt', 'cache', 'pricing'] });
  expect(relaxedFtsQuery('pricing')).toBeNull();
});
// copies.test.ts: the copies differ from their originals only in import lines
it.each([['workers/urls.ts', 'urls.ts']])('%s matches %s', (copy, orig) =>
  expect(bodyOf(copy)).toBe(bodyOf(orig)));   // bodyOf: file text without /^import .*;$/m lines
// sign.test.ts
it('verifies its own signature', ...);       // true
it('refuses a changed body', ...);           // false
it('refuses a timestamp 301 s old', ...);    // false (Review Focus 5)
it('refuses another secret', ...);           // false
// packages/kernel/test/text.test.ts: one case each of normTokens, distance and diffTokens, copied
// from kernel-pg's tests
```

- [ ] **Step 2: Run the tests to make sure they fail**

Run: `npx vitest run packages/documents/src/workers packages/documents/src/service` and `npm test -w @nrvo/kernel -- text`
Expected: FAIL (the modules don't exist).

- [ ] **Step 3: Implement the files listed above**

A `-term` becomes `NOT "term"` after the positive part. A query with no positive term returns null, and so does an empty one. Each term is double-quoted with its inner `"` doubled, so no FTS5 operator survives. Stop words are dropped from both the plain and the relaxed query.

- [ ] **Step 4: Run the tests to make sure they pass**

Run: the same two commands, then `npm test -w @nrvo/documents` and `npx biome check .`
Expected: all PASS; the Postgres module suite is unchanged; biome is clean.

- [ ] **Step 5: Commit**

```bash
git add packages/kernel packages/documents biome.json
git commit -m "Documents: the pure layer for Workers (text helpers, URL copy, FTS5 queries, fetch service contract)"
```

---

### Task 2: `services/fetch` — the guarded fetcher behind signed HTTP

**Files:**

- Create:
  - `services/fetch/package.json` (`@nrvo/fetch-service`, private; deps `@nrvo/documents`; scripts `start`, `test`, `typecheck`).
  - `services/fetch/tsconfig.json` and `services/fetch/vitest.config.ts` (node).
  - `services/fetch/src/server.ts`, `src/main.ts` and `src/spacing.ts`.
  - `services/fetch/src/server.test.ts`.
  - `services/fetch/Dockerfile`, `CLAUDE.md` and `README.md`.
- Modify:
  - Root `package.json`: add `services/*` to the workspaces.
  - `biome.json`: an override for `services/fetch/**` that forbids `@nrvo/kernel-pg`, `@nrvo/host-node`, `@nrvo/host`, the apps and the Workers.
  - Root `CLAUDE.md` and `ARCHITECTURE.md`: one line each on `services/fetch`.

**Interfaces:**

- Consumes:
  - `service/contract.ts` and `service/sign.ts` (Task 1).
  - `@nrvo/documents/net` (`guardedFetch`, `FetchRefused`, `FetchPolicy`, `Resolver`).
  - `/robots` (`robotsAllows`), `/extractRun` (`extractIsolated`) and `/feeds` (`parseFeed`).
  - `/workers/urls` (`hostMatches`, `arxivQueryUrl`).
- Produces:
  - `createFetchServer(opts: { secret: string; userAgent?: string; resolver?: Resolver; allowAddress?: (a: string) => boolean; arxivIntervalMs?: number }): http.Server`.
  - Routes. Every one needs a valid signature (401 otherwise); bodies are at most 26 MiB.
    - `POST /fetch` (JSON `FetchRequest`). It tries `candidates` in order (arXiv: HTML, then PDF) else `url`, with `allowHost: h => allowHosts.some(d => hostMatches(h, d))` and robots checked in `onHop` (except `robotsExemptHosts`). Answers:
      - 200: the raw bytes, with `x-fetch-meta` holding JSON `FetchedMeta`.
      - 304: unchanged.
      - 422: JSON `ServiceError`. `permanent` is true for the codes in jobs.ts `permanentCodes`.
      - 502: a transient upstream failure.
    - `POST /extract`. The body is the bytes; the headers are `content-type` and `x-final-url`. It answers 200 with JSON `ExtractResult` (from `extractIsolated`, with its default limits), or 422 `ServiceError` (`extract_refused`, permanent).
    - `POST /feed` (JSON `FeedRequest`). It answers 200 with JSON `FeedResult`. `arxiv_query` goes through `arxivQueryUrl` and `waitSlot('export.arxiv.org', arxivIntervalMs ?? 3000)` (spacing.ts, in process), with no robots check. `changelog` returns the page itself as one item.
    - `GET /healthz` is unsigned and answers `{ ok: true }`.
  - `main.ts` reads `FETCH_SECRET` (required) and `PORT` (default `8790`). It never logs request bodies or the secret.

- [ ] **Step 1: Write the failing tests**

These use the module's fixture server: start `packages/documents/test/server.ts` and import its resolver and `fixtureOnly`.

```ts
it('answers 401 to an unsigned or stale request'); // Review Focus 5
it('fetches an allowed page: bytes and meta (sha256, contentType)');
it('refuses a host not in allowHosts: 422 code "host", permanent');
it('honours robots.txt on a redirect hop: 422 "robots"');
it('answers 304 when etag matches');
it('extracts HTML into text and sections (extractor "documents/2")');
it('refuses a pathological HTML (too deep): 422 extract_refused');
it('parses an RSS feed into items; unchanged on a matching etag');
it('spaces two arxiv_query polls at least arxivIntervalMs apart'); // interval 200 in test
```

- [ ] **Step 2: Run the tests to make sure they fail**

Run: `npm test -w @nrvo/fetch-service`
Expected: FAIL (`createFetchServer` doesn't exist).

- [ ] **Step 3: Implement `server.ts`, `spacing.ts`, `main.ts` and the Dockerfile**

The Dockerfile uses `node:24-slim`, copies the workspace manifests and the `packages/documents`, `packages/kernel` and `services/fetch` sources, runs `npm ci --omit=dev -w @nrvo/fetch-service`, and starts with `CMD ["node", "services/fetch/src/main.ts"]`, exposing 8790.

- [ ] **Step 4: Run the tests to make sure they pass**

Run: `npm test -w @nrvo/fetch-service && npm run typecheck -w @nrvo/fetch-service`
Expected: PASS, 0 type errors.

Then run: `docker build -f services/fetch/Dockerfile -t nrvo-fetch . && docker run --rm -e FETCH_SECRET=x -p 8790:8790 -d nrvo-fetch && curl -s localhost:8790/healthz`
Expected: `{"ok":true}`. Stop the container. If there's no docker on the machine, record a ruling and run `node services/fetch/src/main.ts` instead.

- [ ] **Step 5: Commit**

```bash
git add services/fetch package.json package-lock.json biome.json CLAUDE.md ARCHITECTURE.md
git commit -m "services/fetch: the guarded document fetcher, extractor and feed reader behind signed HTTP"
```

---

### Task 3: The Workers copy — tables, writes, the allowlist and `spaces.resolveProposal`

**Files:**

- Create:
  - In `packages/documents/src/workers/`: `schema.ts`, `fts.sql`, `documents.ts`, `host.ts`, `config.ts`, `changes.ts`, `ops.ts` (the write and allowlist ops of this task; Task 4 adds the reads) and `index.ts`.
  - `workers/study/src/documents.ts`.
  - `workers/study/src/documents.test.ts`.
- Modify:
  - `workers/study/drizzle.config.ts`: add the module's `src/workers/schema.ts` to the space set.
  - Run `npm run db:generate -w @nrvo/study-worker`. Then `STUDY_DB=space npx drizzle-kit generate --custom --name documents_fts` in `workers/study`, and paste `fts.sql` into the generated file. That is drizzle's way to add SQL it cannot generate; nobody edits it afterwards.
  - `workers/study/src/kernel.ts`: add the op inputs from `@nrvo/documents/contract` and their outputs, and the change entities `document`, `document_triage` and `doc_source`.
  - `workers/study/src/ops/index.ts` (import `../documents.ts` first) and `workers/study/src/ops/spaces.ts` (+ `spaces.resolveProposal`).
  - `workers/study/src/objects/space.ts`: `deliver('job.start')` throws "no flows yet" until Task 5.
  - `biome.json`, the `workers/study/**` override: forbid the bare `@nrvo/documents`, but allow `/contract` and `/workers`.

**Interfaces:**

- Consumes: Task 1's `workers/urls.ts` and the kernel text helpers. `requireSpace`, `currentObject` and `enqueue` from 2a-2 and the host.
- Produces:
  - **Tables** (`workers/schema.ts`): Postgres's columns in SQLite types.
    - `authors` is JSON text, timestamps are `ms` integers, and `doc_sections` has no `search` column.
    - The same unique indexes. No `host_requests`.
  - **Ids** are scoped to the space (`newScopedId(prefix, { kind: 'space', id: spaceId })`, with the Postgres prefixes `doc`, `dsr`, `dsn`, `dsc` and `fit`). An op given only a `documentId` or `sourceId` homes by `homeOfId`.
  - **`fts.sql`** creates `doc_sections_fts`: an external-content FTS5 table over `doc_sections` with columns `title_heading` (= heading || ' ' || doc_title), `heading_path` and `text`, and `tokenize = 'porter unicode61'`. It has insert, delete and update triggers.
  - **`host.ts`:**

```ts
export type DocumentJobKind = 'doc_fetch' | 'doc_extract' | 'feed_poll';
export interface DocumentsWorkerHost {
  requireSpace(
    ctx: Ctx,
    spaceId: string,
    need: 'read' | 'write' | 'manage',
  ): Promise<{ teamId: string }>;
  publish(
    ctx: Ctx,
    spaceId: string,
    change: { entity: 'document' | 'doc_source'; id: string },
  ): void;
  /** Write a queued job row in this transaction and start it after commit; returns the job id. */
  startJob(
    ctx: Ctx,
    job: { kind: DocumentJobKind; spaceId: string; documentId?: string; sourceId?: string },
  ): Promise<string>;
  hasActiveJob(
    ctx: Ctx,
    q: { kinds: DocumentJobKind[]; documentId?: string; sourceId?: string },
  ): Promise<boolean>;
  approvalPolicy?(ctx: Ctx, c: ApprovalCandidate): Promise<'approved' | 'proposed' | undefined>;
}
export function configureDocumentsWorkers(host: DocumentsWorkerHost): void;
```

- **Ops in this task:** `documents.propose`, `approve`, `reject`, `withdraw`, `note`, `list` and `refetch`, and `sources.list`, `sources.save` and `sources.poll`.
  - Descriptions are copied verbatim from `packages/documents/src/ops/documents.ts`.
  - `documents.refetch` and `sources.poll` call `host.startJob` and refuse while `hasActiveJob` is true, as Postgres does. Approving starts a `doc_fetch`.
- **Study's host** (`workers/study/src/documents.ts`):
  - `startJob` inserts into `jobs` (`status: 'queued'`), `enqueue(ctx.db, { kind: 'job.start', payload: { jobId, kind, documentId, sourceId } })`, then `ctx.publish` on topic `jobs`.
  - `approvalPolicy` is a copy of Postgres Study's `agentApproval`.
- **`spaces.resolveProposal`** has Postgres Study's description, input and output, and is web-only with `manage`. It runs in the space object's single transaction (that transaction is the lock). Accepting inserts a `doc_source` with a `create` change in the same group.

* [ ] **Step 1: Write the failing tests** (`documents.test.ts`, ported from `packages/documents/src/ops.test.ts`)

```ts
it(
  'an agent proposes; a member cannot approve (forbidden); a manager approves and a doc_fetch job is queued',
);
it('approve/reject/withdraw are not on MCP (web-only)');
it('the agent approval rule: an explicit primary domain entry approves at once, a subdomain waits');
it('a duplicate URL in the space answers conflict');
it(
  'sources.save replace and add/remove forms; 201 entries is bad_request; a bad domain entry is bad_request',
);
it('changing a source trust changes documents.list trust at once (live trust)');
it('documents.refetch refuses while a fetch job is queued (conflict)');
it('a hand-edited documentId naming another space answers not_found');
it(
  'spaces.resolveProposal accepts into the allowlist and removes the proposal; undo removes the source',
);
it(
  'spaces.resolveProposal on a missing proposal answers not_found; a member gets forbidden; MCP gets not_found',
);
it('changes.revert undoes an approval (the document is proposed again)');
```

- [ ] **Step 2: Run the tests to make sure they fail**

Run: `npm test -w @nrvo/study-worker -- documents`
Expected: FAIL (the ops aren't registered).

- [ ] **Step 3: Implement the files listed above**

`documents.ts` (workers) copies `insertDocument`, `liveTrust`, `toDocumentInfos`, `bestDomainSource`, `defaultApproval`, `normalizeSourceValue`, `allowedHosts`, `hostAllowed` and the `to*Info` mappers onto the SQLite schema. `changes.ts` defines the same three entities with the same fields (`DOCUMENT_DECISION_FIELDS`, `DOCUMENT_TRIAGE_FIELDS`, `SOURCE_FIELDS`).

- [ ] **Step 4: Run the tests to make sure they pass**

Run: `npm test -w @nrvo/study-worker && npm run typecheck -w @nrvo/study-worker && npx biome check .`
Expected: PASS, 0 type errors, biome clean.

- [ ] **Step 5: Commit**

```bash
git add packages/documents workers/study biome.json
git commit -m "Study on Workers: documents and the allowlist (writes, spaces.resolveProposal)"
```

---

### Task 4: Reading documents — `read`, `locate`, `diff`, `find` on FTS5

**Files:**

- Create: `packages/documents/src/workers/anchors.ts`, a copy of `../anchors.ts` on the SQLite schema and the kernel text helpers.
- Modify: `packages/documents/src/workers/ops.ts` (+ `documents.read`, `documents.locate`, `documents.diff` and `documents.find`) and `workers/study/src/kernel.ts`.
- Test: `workers/study/src/documents.test.ts`. It seeds snapshots and sections through a test helper `seedSnapshot(spaceId, documentId, { text, sections })`, which calls the `documents.jobFetched` and `documents.jobExtracted` internal ops of Task 5. **This task therefore defines those two internal ops** (in `workers/jobs.ts`, signatures in Task 5); Task 5 adds the rest.

**Interfaces:**

- Consumes: `toFtsQuery`, `relaxedFtsQuery` and `STOP_WORDS` (Task 1), and the tables (Task 3).
- Produces:
  - **`documents.find` on FTS5.**
    - Ranking: `bm25(doc_sections_fts, 1.0, 0.4, 0.1)` ascending, then ordinal, then id.
    - Snippet: `snippet(doc_sections_fts, 2, '«', '»', '…', 40)`.
    - The relaxed pass is used when full matches number fewer than `limit`. It keeps sections holding at least half of the query's words, with more words held first.
    - It is filtered by live trust as on Postgres and answers `byMeaning: false`. `matchedBy` is `'words'`.

- [ ] **Step 1: Write the failing tests**

```ts
it('find: a "Pricing" section of a prompt caching page ranks first for "prompt caching pricing"');
it('find: quoted phrase, -excluded and OR behave as web search syntax');
it('find: partial matches follow full ones with relaxedQuery: true');
it('find: trust ["primary"] keeps only primary documents');
it.each(['NEAR(a b)', 'x*', '"open', '-only', 'title:x'])('find %j answers, never internal'); // Review Focus 4
it('find never returns proposed, rejected or withdrawn documents');
it(
  'read: fromSection reads a split section whole; a rejected document is not_found for a member, readable by a manager',
);
it('locate: finds a quote moved to another section ("moved") and reports "gone" for a removed one');
it('diff: words removed/added per section and added/removed sections; one snapshot is bad_request');
```

- [ ] **Step 2: Run the tests to make sure they fail**

Run: `npm test -w @nrvo/study-worker -- documents`
Expected: FAIL (the read ops aren't registered).

- [ ] **Step 3: Implement the four ops and `workers/anchors.ts`**

Keep each output shape identical to Postgres. `fetchedAt` is an ISO string.

- [ ] **Step 4: Run the tests to make sure they pass**

Run: `npm test -w @nrvo/study-worker && npm run typecheck -w @nrvo/study-worker`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/documents workers/study
git commit -m "Study on Workers: reading documents (read, locate, diff, find on FTS5)"
```

---

### Task 5: Background work — Workflows, R2, the service client, polling, and `jobs.list` waiting

**Files:**

- Create:
  - `packages/documents/src/workers/jobs.ts` (the internal ops).
  - `workers/study/src/fetchService.ts`.
  - `workers/study/src/flows/docFetch.ts`, `feedPoll.ts` and `feedSweep.ts`.
  - `workers/study/src/flows/flows.test.ts` and `workers/study/src/jobs.test.ts`.
- Modify:
  - `workers/study/src/objects/space.ts`: `deliver('job.start')`, `jobStep(name, input)` → `runSystemOp` and `pollDueFeeds()`.
  - `workers/study/src/objects/account.ts`: `spaceIds(): Promise<string[]>`, the initialized rows.
  - `workers/study/src/ops/jobs.ts`: `watch` for `waitSec`.
  - `workers/study/src/env.ts`, `cloudflare.config.ts` and `vitest.config.ts`.
    - Bindings: `DOCUMENTS` (R2, bucket `study-documents`), `DOC_FETCH_FLOW`, `FEED_POLL_FLOW` and `FEED_SWEEP_FLOW`; `FEED_SWEEP_FLOW` gets `schedules: '*/15 * * * *'`.
    - Text binding `FETCH_URL` (default `http://127.0.0.1:8790`).
    - Optional secret `FETCH_SECRET`.
  - `workers/study/src/index.ts`: export the flows.

**Interfaces:**

- Consumes: the service contract and signing (Task 1), the routes (Task 2), and `host.startJob` with its `job.start` messages (Task 3).
- Produces:
  - **`fetchService.ts`:**
    - `interface FetchService { fetch(req: FetchRequest): Promise<{ unchanged: true } | { meta: FetchedMeta; bytes: Uint8Array }>; extract(bytes: Uint8Array, contentType: string, finalUrl: string): Promise<ExtractResult>; feed(req: FeedRequest): Promise<FeedResult> }`.
    - A refused request throws `FetchServiceError { code, message, permanent }`. Unreachable, 5xx or 502 throws a plain `Error`, which is retried.
    - `fetchService(env): FetchService` signs with `FETCH_SECRET`. When the secret is missing, every call throws `FetchServiceError('unconfigured', 'The fetch service is not configured.', true)`.
    - `setFetchServiceForTests(f: FetchService | null)`.
  - **Internal ops** (`surfaces: ['internal']`, home = space, run as the system):
    - `documents.jobPlan {jobId, documentId}`:
      - It returns `{ url, candidates, allowHosts, etag, lastModified, latestHash, needsExtract } | null`.
      - It answers null, and marks the job `done` with progress "no longer approved", when the document is gone or not approved.
      - Otherwise it marks the job `running`.
    - `documents.jobFetched {jobId, documentId, snapshotId, meta, objectKey}`:
      - It returns `{ extractJobId: string | null }`.
      - It re-checks that the document is approved. If not: no snapshot, and the job is `done` "no longer approved" (Review Focus 2).
      - Unchanged bytes add no snapshot.
      - New bytes insert a snapshot, finish the `doc_fetch` job, and insert a `doc_extract` job (`running`) in the same transaction.
    - `documents.jobExtracted {jobId, snapshotId, result}` saves the text and sections. The newest extracted snapshot becomes the latest, and the job is `done`.
    - `documents.jobFailed {jobId, documentId?, sourceId?, message}` sets the job `failed` and `fetchError` or `pollError` (≤ 1000 chars).
    - `sources.jobPlan {jobId, sourceId}` → `FeedRequest | null`.
    - `sources.jobPolled {jobId, sourceId, result}`: new items become documents under the module's auto-approve rule. Each approved one starts a `doc_fetch` through `host.startJob`. It sets `lastPolledAt`, the validators and `pollError: null`, and the job `done`.
    - `sources.sweep {}` starts a `feed_poll` for each due feed with no active poll.
  - Every job status change calls `ctx.publish('jobs', …)`.
  - **Flows.** The instance id is the job id; params are `{ spaceId, jobId, documentId? | sourceId? }`. Each step returns at most a few hundred bytes: bytes go to R2, and text goes to the space object inside the step.
    - `DocFetchFlow` steps:
      - `plan`.
      - `fetch`, retried 3 times exponentially from 10 s. It calls `service.fetch`. Unchanged → `jobFetched` with no snapshot. Changed → R2 `put` at `spaces/<spaceId>/documents/<documentId>/<snapshotId>.<ext>` → `jobFetched`.
      - `extract`, retried 2 times. It does R2 `get`, then `service.extract`, then `jobExtracted`.
      - A `FetchServiceError` with `permanent` becomes `NonRetryableError`. Any error that ends the flow calls `jobFailed` in a final `step.do('fail')` (Review Focus 1).
    - `FeedPollFlow`: `plan`, then `poll`, then `jobPolled`, with the same failure rule.
    - `FeedSweepFlow` (scheduled): calls `account.spaceIds()`, then each space's `pollDueFeeds()` (→ `sources.sweep`), one step per space.
  - **`SpaceObject.deliver('job.start', {jobId, kind, …})`** does `env.<FLOW>.create({ id: jobId, params })`. An "already exists" error counts as delivered (Review Focus 3).
  - **`jobs.list` waiting.** `watch` subscribes to the space bus topic `jobs`. It waits while any listed job is queued or running, up to `waitSec`, then runs again.

- [ ] **Step 1: Write the failing tests** (using `introspectWorkflowInstance` and a fake `FetchService`)

```ts
it('approve → fetch → extract: the document has a latest snapshot with sections; jobs end done');
it('an unchanged fetch adds no snapshot');
it('a permanent refusal (robots) fails the job at once with the reason on fetchError');
it('the service down: retries, then the job is failed with fetchError set'); // Review Focus 1
it('rejected while fetching: no snapshot, job done "no longer approved"'); // Review Focus 2
it('job.start delivered twice starts one Workflow'); // Review Focus 3
it('an extraction of 2 MB text is saved (steps return summaries, not text)');
it(
  'feed poll: new items proposed; autoApprove + primary + domain entry approves and queues a fetch',
);
it('sweep starts a poll only for due feeds without an active poll');
it('jobs.list waitSec returns when the job finishes, not at the deadline');
it('jobs.list waitSec with nothing pending answers at once');
it('without FETCH_SECRET a fetch fails with "The fetch service is not configured."');
```

- [ ] **Step 2: Run the tests to make sure they fail**

Run: `npm test -w @nrvo/study-worker -- flows jobs`
Expected: FAIL.

- [ ] **Step 3: Implement the files listed above**

The step functions take `(env, params, step: Steps)`, as Factory's `prCheckSteps` does, so the tests can also drive them with a fake step.

- [ ] **Step 4: Run the tests to make sure they pass**

Run: `npm test -w @nrvo/study-worker && npm run typecheck -w @nrvo/study-worker && npx biome check .`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/documents workers/study
git commit -m "Study on Workers: fetching, extraction and feed polls as Workflows through services/fetch"
```

---

### Task 6: Catalog parity, the web app, deploy and smoke

**Files:**

- Modify:
  - `workers/study/scripts/postgres-catalog.mjs`: include the documents and sources ops and `spaces.resolveProposal`. Regenerate `src/__snapshots__/postgres-catalog.json`.
  - `workers/study/src/catalog.test.ts`: the "ported" list now includes them.
  - `workers/study/src/index.ts`: `/api/capabilities` gets `ported.documents: true`.
  - `workers/study/scripts/smoke.mjs`: + steps 6 and 7.
  - `workers/study/README.md`, `CLAUDE.md` and `ARCHITECTURE.md`; `packages/documents/CLAUDE.md` (the Workers copy, its rules, the service); and `services/fetch/README.md` (run locally).

**Interfaces:**

- Consumes: everything above.
- Produces:
  - The smoke check's new steps:
    - **6:** a manager adds `example.com` (primary), proposes `https://example.com/`, approves it, and waits with `jobs.list` `waitSec`. `documents.read` then has text.
    - **7:** `documents.find` "example domain" returns it.
  - The web app shows the documents, sources and proposals screens. The overview's Stats and NeedsYou stay hidden until the wiki is ported.

- [ ] **Step 1: Write the failing test**

Regenerate the Postgres catalog. Then `catalog.test.ts` fails on the newly listed ops until Tasks 3–5's descriptions and inputs match exactly. Fix any difference in the Workers copy, never in the snapshot.

Run: `node workers/study/scripts/postgres-catalog.mjs && npm test -w @nrvo/study-worker -- catalog`
Expected: PASS. If it fails, the diff names the op that differs.

- [ ] **Step 2: Capabilities and web**

Run: `npm test -w @nrvo/study-web && npm run build -w @nrvo/study-web`
Expected: PASS. The web app needs no code change: `usePorted('documents')` turns the screens on.

- [ ] **Step 3: Deploy locally**

1. Write the secret without printing it: `umask 077; mkdir -p ~/.config/nrvo-study; [ -f ~/.config/nrvo-study/secrets.json ] || printf '{"FETCH_SECRET":"%s"}' "$(openssl rand -hex 32)" > ~/.config/nrvo-study/secrets.json`
2. Start the service in the background with that secret (docker run, or `node services/fetch/src/main.ts`, `FETCH_SECRET` read from the file by `jq`, never echoed).
3. Build and deploy Study as in 2a-2, adding `--secrets-file ~/.config/nrvo-study/secrets.json`.

Expected: "Deploy complete". The R2 bucket `study-documents` exists: create it with `ocd` if the deploy says it's missing, and ledger the command.

- [ ] **Step 4: Smoke**

Run: `node workers/study/scripts/smoke.mjs --url $URL`
Expected: PASS 1–7. If step 6 fails because the Worker cannot reach the service at `FETCH_URL`, set `FETCH_URL` to an address the daemon reaches (the host's LAN or docker bridge address), ledger it, and rerun.

Also check the sweep: `ocd` lists `FEED_SWEEP_FLOW` with its schedule, or a ruling records that schedules are unsupported locally.

- [ ] **Step 5: Commit**

```bash
git add workers/study packages/documents services/fetch
git commit -m "Study on Workers: documents ported (catalog parity, web, deploy, smoke)"
```

## Closing checks

- `npm test` for `@nrvo/kernel`, `@nrvo/host`, `@nrvo/factory`, `@nrvo/study-worker`, `@nrvo/fetch-service`, `@nrvo/documents` (pure tests; `TEST_DATABASE_URL` if set), `@nrvo/ui` and `@nrvo/study-web`. Expected: all pass.
- `git diff --stat main -- apps/study/server apps/autologger`. Expected: empty.
- Factory's catalog snapshot is unchanged. Biome is clean (the pre-existing warnings only).
