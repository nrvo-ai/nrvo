# Plan 2a-2: the Study Worker — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `workers/study` runs on open-compute with Study's own ops (me, teams, spaces, tokens, changes, jobs), MCP and OAuth, and the Study web app pointed at it, with documents, wiki and recordings hidden until plans 2a-3, 2a-4 and 2b port them.

**Architecture:** Same shape as Factory: one `AccountObject` (identity, personal teams, the index of spaces), one `SpaceObject` per space (the space row, its change log, its jobs table), the host's router in front. An op on a space is homed in its `SpaceObject`. The router learns the space's team from the account's index (`teamOf`). A space's writes that the index must reflect (create, rename) reach the account through a new durable outbox in `@nrvo/host`. Op names, inputs, outputs and descriptions come from Postgres Study's contract and ops, verbatim.

**Tech Stack:** TypeScript, Cloudflare Workers + SQLite Durable Objects on open-compute (`cf` CLI, `ocd`), Drizzle durable-sqlite, `@nrvo/host`/`@nrvo/kernel`, vitest Workers pool, Vite + React (`apps/study/web`).

**Spec:** `docs/superpowers/specs/2026-12-14-plan-2a-study-on-workers-design.md` (part 3, first of three plans: 2a-2 Worker, 2a-3 documents + `services/fetch`, 2a-4 wiki + search + export).

## Global Constraints

- "Same names, inputs, outputs, descriptions, authorization and trust rules" as Postgres Study. Inputs come from `@nrvo/study-server/contract` (pure zod; the single source until 2b moves it into `workers/study`). Descriptions and `surfaces` are copied verbatim from `apps/study/server/src/ops/study.ts`.
- Web-only ops stay web-only (`spaces.update`, `sources.save`, … as in Postgres Study).
- Missing access answers `not_found`. Team role → access: owner/admin → `manage`, member → `write` (`apps/study/server/src/scopes.ts`).
- Study starts fresh: no data import.
- Workers never import each other. Nothing new imports `kernel-pg` or `host-node` directly. Erasable TypeScript. New behaviour is an op.
- Every table comes from a generated migration set: account set = Study account schema + `packages/host/src/schema.ts` + `packages/kernel/src/schema.ts`; space set = Study space schema + kernel schema. These are new apps, so plain `migrate`, not `migrateWithBaseline`.
- AutoLogger and Postgres Study are unchanged. Factory's op catalog is unchanged except where Task 1 moves shared code (byte-identical names, descriptions and inputs).

## Review Focus

1. **A hand-edited space id naming another team's space** answers `not_found`, never that space's data. `teamOf` reads the team from the account index by the full space id. Test in Task 4 (`another team's space is not found`).
2. **Two `spaces.create` calls with the same code in one team** produce one space and one `conflict`, including when they race. The code is unique in the account index, and the space object is only created after the index row exists. Test in Task 4 (`duplicate code conflicts`).
3. **A rename whose outbox delivery fails at first** (the account is unavailable) still reaches the index later. Test in Task 2 (`retries until delivered`).
4. **An agent (MCP) calling a web-only op** (`spaces.update`) gets `not_found`. Test in Task 4 (`web-only ops are not on MCP`).
5. **`jobs.list` with `waitSec`** answers at once with `[]` when nothing is pending, instead of holding for 55 s. Test in Task 4 (`jobs.list returns at once when nothing is pending`).

---

### Task 1: Personal access token ops in `@nrvo/host`

Factory and Study both need `tokens.list`, `tokens.create` and `tokens.revoke`. Code two apps need moves into a package in its own commit, with every app's op catalog unchanged.

**Files:**

- Create: `packages/host/src/tokenOps.ts`, `packages/host/test/tokenOps.test.ts`
- Modify: `packages/host/src/index.ts`, `workers/factory/src/ops/account.ts` (use it), `packages/host/CLAUDE.md` (layout line)

**Interfaces:**

- Produces: `registerTokenOps(descriptions: { list: string; create: string; revoke: string }): void`. It defines the three ops exactly as Factory's are today (inputs, outputs, `surfaces: ['web']`, kinds), homed in the account object, with the app's descriptions. Input schemas: export `tokenOpInputs` (the three zod schemas Factory's contract has today) for the app's `useOpInputs`.

- [ ] **Step 1: Snapshot Factory's catalog.** Write `workers/factory/src/catalog.test.ts`, `factory op catalog is unchanged`. It serializes `listOps()` (name, kind, surfaces, description, and the JSON schema of the input via `z.toJSONSchema`) and compares it to `toMatchFileSnapshot('./__snapshots__/catalog.json')`. Run `npm test -w @nrvo/factory -- catalog -u` once on the current code to write the snapshot, then commit it alone: `git commit -m "Factory: snapshot of the op catalog"`.
- [ ] **Step 2: Write the failing host test** in `tokenOps.test.ts`, using the host test worker:
  - `create returns the secret once, list never shows it`
  - `revoke stops the token`: `resolveActor` with it → null
  - `another user's token cannot be revoked`: `not_found`
  - `the ops are web-only`: `opServes('tokens.create', 'mcp')` is false
    Run: `npm test -w @nrvo/host -- tokenOps`. Expected: FAIL (`registerTokenOps` not exported).
- [ ] **Step 3: Move the code.** Move the three ops from `workers/factory/src/ops/account.ts` into `tokenOps.ts`, parameterized by descriptions only. Factory calls `registerTokenOps({...its three descriptions verbatim...})`.
      Run: `npm test -w @nrvo/host && npm test -w @nrvo/factory`. Expected: all pass, the catalog snapshot unchanged.
- [ ] **Step 4: Commit.** `git commit -m "Host: personal access token ops, shared (moved from Factory)"`

### Task 2: A durable outbox in `@nrvo/host`

**Files:**

- Create: `packages/host/src/outbox.ts`, `packages/host/test/outbox.test.ts`
- Modify: `packages/host/src/schema.ts` (add `outbox`), `packages/host/src/scoped.ts` (`alarm()` delivers), `packages/host/src/index.ts`, the host test worker and its sets (`npm run db:generate -w @nrvo/host`; the team test set now includes the host schema's `outbox` table through a new `packages/host/src/outboxSchema.ts` file, kept separate from the identity tables), `packages/host/CLAUDE.md`

**Interfaces:**

- Produces:
  - `outbox` table (in `src/outboxSchema.ts`): `id text pk`, `kind text not null`, `payload text not null` (JSON), `attempts integer not null default 0`, `nextAt integer not null` (ms), `createdAt`. Index on `nextAt`.
  - `enqueue(db: Db, msg: { kind: string; payload: unknown }): Promise<void>`: inside an op's `run`, in the same transaction as the write.
  - `ScopedObjectBase` gets `protected deliver(kind: string, payload: unknown): Promise<void>`. It throws by default; the app overrides it to send one message, for example an RPC to its account object, and it must be idempotent.
  - After every op that enqueued, and from `alarm()`, the object delivers due rows oldest first. A success deletes the row. A throw sets `attempts + 1` and `nextAt = now + min(2^attempts × 1 s, 10 min)` and schedules the alarm for the earliest `nextAt`. Messages are never dropped, and each failure logs its kind and attempt count (never the payload).
  - Account-homed ops never enqueue; the outbox is for scoped objects.
  - Apps add `packages/host/src/outboxSchema.ts` to every scoped object set.

- [ ] **Step 1: Write the failing tests** (test team object overrides `deliver` to call a test RPC that fails while a flag is set):
  - `delivers after commit`: an op enqueues and the message arrives; the row is gone.
  - `nothing is sent when the op fails`: the op enqueues then throws, so no row and no delivery.
  - `retries until delivered`: delivery fails twice (flag), `attempts` is 2 and an alarm is set. Clear the flag, run the alarm with `runDurableObjectAlarm`, and the message arrives exactly once.
  - `keeps order`: two messages from two ops arrive in enqueue order.
    Run: `npm test -w @nrvo/host -- outbox`. Expected: FAIL.
- [ ] **Step 2: Implement.** Run the same command. Expected: PASS. Then `npm test -w @nrvo/host && npm test -w @nrvo/factory` (Factory unaffected: its team set does not include the outbox, and its `TeamObject` never enqueues).
- [ ] **Step 3: Commit.** `git commit -m "Host: a durable outbox for scoped objects"`

### Task 3: `workers/study` scaffold

**Files:**

- Create:
  - `workers/study/{package.json,tsconfig.json,cloudflare.config.ts,vite.config.ts,vitest.config.ts,drizzle.config.ts,README.md,CLAUDE.md,ARCHITECTURE.md}`
  - `workers/study/src/{index.ts,env.ts,router.ts,kernel.ts,mcp.ts,sql.d.ts}`
  - `workers/study/src/schema/{account.ts,space.ts}`, `workers/study/src/objects/{account.ts,space.ts,stubs.ts,current.ts}`
  - `workers/study/drizzle/{account,space}/` (generated), `workers/study/src/test/helpers.ts`, `workers/study/src/objects/objects.test.ts`
- Modify: root `package.json` workspaces if needed; root `CLAUDE.md` and `ARCHITECTURE.md` (Study now also in `workers/study`); `biome.json` (the Workers import rules apply to `workers/study`)

Model every file on Factory's counterpart. Differences:

- **Account schema:** `personal_teams (user_id pk → team_id)`, and `spaces_index (id pk, team_id not null, name, code, kind, initialized boolean not null default false, created_at)` with a unique `(team_id, code)` and an index on `team_id`. `onUserCreated` makes the personal team, as Factory does, named `${name || email} (personal)`.
- **Space schema:** `spaces` holds one row: Postgres Study's `spaces` columns with SQLite types (JSON as text, `mode: 'json'`). Also `jobs`: the columns Postgres Study's `jobs.list` returns, empty until 2a-3. Plus the kernel schema and `outboxSchema.ts`.
- **Router:**
  - `objects: { space: env.SPACE }`.
  - `teamOf(home)`: for `kind === 'space'`, call `AccountObject.teamOfSpace(home.id)`, which reads `spaces_index`. Anything else, or no index row, throws `not_found`.
  - Space ids: `newId('spc')` (unscoped). The `SpaceObject` is named `space:<id>`, and ids it mints are `newScopedId(prefix, { kind: 'space', id })`.
- **`SpaceObject.deliver`:** kinds `space.indexed` (payload: id, teamId, name, code, kind) and `space.renamed` → `AccountObject.upsertSpaceIndex(...)`. It is idempotent (an upsert by id).
- **MCP:** Study's server name, title and instructions copied verbatim from `apps/study/server/src/mcp.ts`, minus nothing: the instructions are agent documentation and stay whole (2a-4 and 2b fill in the tools they mention).
- **Capabilities** (`/api/capabilities`): the same fields Postgres Study serves, plus `ported: { documents: false, wiki: false, recordings: false }`.
- **Settings:** `STUDY_PUBLIC_URL` (required), `DEV_LOGIN`, `STUDY_REQUIRE_APPROVAL`, `SUPERADMIN_EMAILS`, `GOOGLE_CLIENT_ID`/`_SECRET`, `POSTHOG_KEY`/`_HOST`; the same names and meanings as Postgres Study's env where it has them.

- [ ] **Step 1: Write the failing tests** in `objects.test.ts`, as Factory's:
  - `the account object has the host tables and Study's account tables only`: users, teams, changes, personal_teams, spaces_index; no spaces.
  - `a space object has the space tables only`: spaces, jobs, changes, outbox; no users.
    Run: `npm test -w @nrvo/study-worker` (package name `@nrvo/study-worker`). Expected: FAIL (no package yet, or the tables are missing).
- [ ] **Step 2: Build the scaffold and generate both sets.** Run: `npm run db:generate -w @nrvo/study-worker && npm test -w @nrvo/study-worker`. Expected: PASS.
- [ ] **Step 3: Commit.** `git commit -m "Study on Workers: the Worker, its objects and migration sets"`

### Task 4: Study's own ops on Workers

**Files:**

- Create: `workers/study/src/scopes.ts` (`requireTeam`, `requireSpace` with Postgres Study's levels), `workers/study/src/ops/{index.ts,account.ts,spaces.ts,changes.ts,jobs.ts}`, `workers/study/src/study.test.ts`, `workers/study/src/catalog.test.ts`, `workers/study/scripts/postgres-catalog.mjs`, `workers/study/src/__snapshots__/postgres-catalog.json`

**Interfaces:**

- Consumes: `registerTokenOps`, `tokenOpInputs` (Task 1); `enqueue`, `deliver` (Task 2); the objects and `teamOfSpace` (Task 3).
- Produces the ops `me.get`, `teams.list`, `tokens.*`, `spaces.list`, `spaces.get`, `spaces.create`, `spaces.update`, `spaces.proposeSource`, `changes.list`, `changes.revert` and `jobs.list`. The bodies are ported from `apps/study/server/src/ops/study.ts`; outputs have the same shapes.
  - **Homes:**
    - `spaces.create` → account. It inserts the index row with `initialized: false` (unique code per team: `conflict` with Postgres Study's message). Then its `afterCommit` calls `SpaceObject.init(row)`, which creates the space row and records the `create` change, and marks the index row `initialized: true`. `init` is idempotent.
      - If `init` fails, the op answers `unavailable`.
      - A later `spaces.create` with the same team and code, whose index row is not initialized, re-runs `init` for that row and returns it, instead of conflicting.
      - `spaces.list` leaves out rows that are not initialized.
    - `spaces.list` → account: the index, filtered to the caller's teams, with access from their role.
    - `spaces.get`, `spaces.update`, `spaces.proposeSource`, `changes.*`, `jobs.list` → `{ kind: 'space', id: spaceId }`.
    - `spaces.update` enqueues `space.renamed` when the name changes.
  - `spaces.resolveProposal` waits for 2a-3 (it saves through `sources.save`), so it is left out of the catalog for now.

- [ ] **Step 1: Write the Postgres catalog snapshot script.** `scripts/postgres-catalog.mjs` imports `apps/study/server/src/ops/index.ts` (with dummy env, no database connection opened at import). It writes `listOps()` for the ops above as name, kind, surfaces, description and input JSON schema to `src/__snapshots__/postgres-catalog.json`.
      Run: `node workers/study/scripts/postgres-catalog.mjs`. Expected: a file with those ops. If importing the ops opens a connection, ledger a ruling and read the definitions from the source instead.
- [ ] **Step 2: Write the failing tests.**
  - `catalog.test.ts` → `ported ops match Postgres Study`: for every op in the snapshot, the Workers `listOps()` entry has the same kind, surfaces, description and input schema.
  - `study.test.ts`:
    - `me.get names the personal team`.
    - `spaces.create makes a space in the personal team and lists it`: create, then `spaces.list` shows it, and `spaces.get` returns the Postgres output shape.
    - `a create whose space failed to start is completed by a retry`: make `init` throw once (test hook), so `unavailable`. The same create again returns the space, and `spaces.list` shows it once.
    - `duplicate code conflicts`: two creates with the same code in one team (also run concurrently with `Promise.allSettled`) → one space, one `conflict`.
    - `another team's space is not found`: a user of team B calls `spaces.get` with team A's space id → `not_found`.
    - `a member writes, only owners and admins manage`: a member calls `spaces.update` → `not_found`; an admin succeeds.
    - `rename reaches the index`: `spaces.update` with a new name, then `spaces.list` shows it (after the outbox delivers).
    - `web-only ops are not on MCP`: `spaces.update` with an MCP bearer token → `not_found`.
    - `changes.list and changes.revert undo an update`.
    - `jobs.list returns at once when nothing is pending`: `waitSec: 55` returns `[]` within 1 s.
    - `spaces.proposeSource stores the proposal for a person`.
      Run: `npm test -w @nrvo/study-worker`. Expected: FAIL.
- [ ] **Step 3: Implement the ops.** Run the same command. Expected: all pass.
- [ ] **Step 4: Commit.** `git commit -m "Study on Workers: Study's own ops (spaces, account, changes, jobs)"`

### Task 5: The web app on the Worker; local deploy

**Files:**

- Modify: `apps/study/web/src/App.tsx` and the space layout, to hide the documents, wiki, recordings and exports navigation and routes when `capabilities.ported.<area>` is `false` (missing field = shown, so Postgres Study is unchanged). Also `apps/study/web/src/api.ts`, for the `ported` type.
- Modify: `workers/study/vite.config.ts` (builds `apps/study/web` into the Worker's assets, as Factory builds its `web/`), `workers/study/README.md` (run, deploy, settings, smoke checks)
- Create: `workers/study/scripts/smoke.mjs`

- [ ] **Step 1: Hide unported areas.** Run `npm run build -w @nrvo/study-web && npm run build -w @nrvo/study-worker`. Expected: both build.
- [ ] **Step 2: Write `smoke.mjs`** (`--url`, dev sign-in as `smoke-study@example.com`). It exits 0 with PASS lines, or 1:
  1. `/api/capabilities` has `ported.wiki === false`.
  2. `spaces.create`, then `spaces.list` includes it.
  3. `spaces.update` renames it, and `spaces.list` shows the new name within 5 s (the outbox).
  4. A personal access token from `tokens.create` lists MCP tools with `spaces_list` and without `spaces_update`.
  5. Run `workers/factory/scripts/smoke-oauth.mjs --url <study url>` (its steps are app-neutral apart from the `cards_list` tool check). Generalize it with `--expect-tool <name>`, and Factory's README keeps `cards_list` as the default.
- [ ] **Step 3: Deploy to the local daemon** as a second Worker named `study`, at `http://study.<account>.localhost:8787`, following Factory's deploy (README). Then run `node workers/study/scripts/smoke.mjs --url $URL`. Expected: all PASS. Open the URL in a browser and check that sign-in, the spaces list, creating a space, and `/oauth/consent` with Study's wording work, and that no documents, wiki or recordings links show.
- [ ] **Step 4: Commit.** `git commit -m "Study on Workers: the web app on the Worker, hidden areas, smoke check"`

## Closing checks

- `npm test -w @nrvo/host && npm test -w @nrvo/factory && npm test -w @nrvo/study-worker && npm test -w @nrvo/ui`: all pass. The Factory catalog snapshot is unchanged since Task 1 Step 1.
- `npm run build -w @nrvo/study-web`: builds. `git diff --stat c90f746 -- apps/study/server apps/autologger` is empty.
- `npx biome check .`: clean.
