# Plan 2a-1: host/kernel migrations and the shared OAuth consent screen — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Host and kernel tables change through generated Drizzle migrations (existing Factory objects keep their data), and one consent screen in `@nrvo/ui` lets MCP clients connect to Factory with OAuth.

**Architecture:** The host and kernel stop running hand-written DDL in their object constructors. Each app's Drizzle config includes the host and kernel schema files, so every Durable Object class has one migration set covering everything it stores; a host helper, `migrateWithBaseline`, marks the generated baseline as applied on objects whose tables were created by the old DDL. The consent page moves from Study's web app into `@nrvo/ui` with app-supplied copy; Factory routes `/oauth/consent` to it (the host's OAuth server already does the rest).

**Tech Stack:** TypeScript, Drizzle ORM 0.45 / drizzle-kit 0.31 (`durable-sqlite`), Cloudflare Workers Durable Objects on open-compute, vitest Workers pool, React + wouter, `@nrvo/ui`.

**Spec:** `docs/superpowers/specs/2026-12-14-plan-2a-study-on-workers-design.md` (parts 1 and 2; part 3, Study on Workers, gets its own plan).

## Global Constraints

- Generated migrations are never edited. If a generated baseline differs from the legacy DDL, change the Drizzle definition (never the migration) until they match, and ledger a ruling.
- The baseline "must equal today's DDL exactly (a test compares them), and a test upgrades an object created with the old DDL and data. This holds for every deployed Factory object."
- The legacy DDL to compare against is the text of `HOST_IDENTITY_DDL` and `KERNEL_CHANGES_DDL` at commit `734f6a6`, copied verbatim.
- AutoLogger and Postgres Study op catalogs and suites unchanged; AutoLogger's `ConsentPage` is not touched.
- Postgres Study's consent screen behaves identically after switching to the shared one (same title, copy, states, buttons).
- Root CLAUDE.md rules: no new routes (`/oauth/consent` is a SPA page served by assets; the OAuth server routes already exist), erasable TypeScript on servers, Workers tests in the vitest Workers pool.
- `@nrvo/ui` never imports `apps/*`; app-specific copy comes in through props.
- Biome passes (`npx biome check`), as the pre-push hook enforces.

## Review Focus

1. A Factory object deployed at an older migration (journal stops before the last pre-baseline entry) upgrades: the missing pre-baseline migrations run before the baseline is marked, never skipped. Test in Task 2 (`upgrades an object behind on its own migrations`).
2. A brand-new object (no `changes` table) runs the full set, including the baseline, with no marking. Test in Task 2 (`a fresh object runs the baseline`).
3. Restarting an upgraded object is a no-op: the baseline is not marked twice and no migration re-runs. Test in Task 2 (`second start changes nothing`).
4. Partial index `team_one_owner` and check `changes_scope` exist in the generated baseline as in the DDL (column-only comparison misses them). Asserted in Task 2's comparison test.
5. The consent page reached while signed out returns to `/oauth/consent?request=…` after sign-in, not to `/`. Factory's `SignIn` already carries `return=` path+search; Task 5's smoke script asserts the authorize redirect target, and Task 5 Step 1 checks that the `Gate` keeps the URL (no `<Redirect>` catches `/oauth/consent`).

---

### Task 1: Kernel `changes` table from a generated migration

**Files:**

- Create: `packages/kernel/drizzle.config.ts`, `packages/kernel/test/drizzle/` (generated)
- Modify: `packages/kernel/src/schema.ts` (drop `KERNEL_CHANGES_DDL`, fix the header comment), `packages/kernel/src/register.ts:19` (comment), `packages/kernel/test/worker.ts`, `packages/kernel/vitest.config.ts` (sql-as-text plugin, as `workers/factory/vitest.config.ts`), `packages/kernel/package.json` (`db:generate` script, `drizzle-kit` devDependency at `^0.31.0`)
- Test: `packages/kernel/test/changes.test.ts` (existing suite must stay green)

**Interfaces:**

- Produces: `KERNEL_CHANGES_DDL` no longer exported from `@nrvo/kernel`. The `changes` table is created only through migrations generated from `packages/kernel/src/schema.ts`.

- [ ] **Step 1: Generate the kernel test set.** `drizzle.config.ts`: `dialect: 'sqlite'`, `driver: 'durable-sqlite'`, `schema: './src/schema.ts'`, `out: './test/drizzle'`. Run `npm run db:generate -w @nrvo/kernel`.
      Expected: `test/drizzle/0000_*.sql` containing `CREATE TABLE \`changes\``, the seven indexes and `CONSTRAINT "changes_scope" CHECK`.
- [ ] **Step 2: Switch the test object.** `TestObject` in `test/worker.ts` runs `migrate(this.db, migrations)` from `drizzle-orm/durable-sqlite/migrator` with `test/drizzle/migrations.js` instead of the DDL. Delete `KERNEL_CHANGES_DDL` from `src/schema.ts`.
- [ ] **Step 3: Run the kernel suite.** Run: `npm test -w @nrvo/kernel`
      Expected: all pass. Typecheck: `npx tsc -p packages/kernel --noEmit` reports nothing. `packages/host` does not compile yet (it still imports the DDL). That is fixed in Task 2, so do not commit until Task 2 Step 6.

### Task 2: Host migrations and `migrateWithBaseline`

**Files:**

- Create: `packages/host/src/migrate.ts`, `packages/host/src/testing.ts` (subpath export `@nrvo/host/testing` in `package.json` `exports`), `packages/host/drizzle.config.ts`, `packages/host/test/drizzle/account/`, `packages/host/test/drizzle/team/` (generated), `packages/host/test/migrate.test.ts`
- Modify: `packages/host/src/account.ts`, `packages/host/src/scoped.ts`, `packages/host/src/schema.ts` (drop `HOST_IDENTITY_DDL`, fix the header comment), `packages/host/src/index.ts` (export `migrate.ts`), `packages/host/test/worker.ts`, `packages/host/test/schema.test.ts`, `packages/host/vitest.config.ts` (sql-as-text plugin), `packages/host/package.json`, `packages/host/CLAUDE.md`, `packages/kernel/CLAUDE.md`
- Test: `packages/host/test/migrate.test.ts`, `packages/host/test/schema.test.ts`

**Interfaces:**

- Consumes: Task 1 (no kernel DDL).
- Produces:
  - `export interface MigrationSet { journal: { entries: { idx: number; when: number; tag: string; breakpoints: boolean }[] }; migrations: Record<string, string> }`
  - `export async function migrateWithBaseline(db: Db, storage: DurableObjectStorage, set: MigrationSet, baselineTag: string): Promise<void>`
  - From `@nrvo/host/testing`: `LEGACY_HOST_IDENTITY_DDL: string`, `LEGACY_KERNEL_CHANGES_DDL: string` (verbatim from `734f6a6`), and `schemaSnapshot(sql: SqlStorage): SchemaSnapshot`. The snapshot is per table: `PRAGMA table_info`, `PRAGMA index_list` with each index's `index_info` columns, `unique` and `partial`, `PRAGMA foreign_key_list` (table, from, to, on_delete) and the table's CHECK constraint names parsed from `sqlite_master.sql`. Tables are sorted by name, `__drizzle_migrations` and `_cf_*` are excluded, and auto-index names are normalized.
  - `AccountObjectBase` and `ScopedObjectBase` no longer create any table. `migrate()` must create the host and kernel tables (account) or the kernel `changes` table (scoped), and the doc comments say so.

`migrateWithBaseline` algorithm (the part the signature does not determine):

1. Find the entry whose `tag === baselineTag`. If there is none, throw `Error('unknown baseline <tag>')`.
2. `legacy` = `sqlite_master` has table `changes`, and `__drizzle_migrations` is missing or has no row with `created_at >= baseline.when`.
3. If `legacy`: run Drizzle's `migrate(db, prefix)`, where `prefix` holds only the entries with `when < baseline.when` (so an object behind on its own migrations catches up first). Then insert `("hash","created_at") VALUES ('', baseline.when)` into `__drizzle_migrations`, which is what Drizzle's migrator writes.
4. Run `migrate(db, set)`.

- [ ] **Step 1: Write the failing tests** in `test/migrate.test.ts`, each in its own object via `runInDurableObject`. The set is built in the test: `0000_app` (`CREATE TABLE app_things (id text primary key)`), `0001_baseline` (the generated host test account set's `0000` SQL), `0002_after` (`ALTER TABLE users ADD COLUMN nickname text`), with `when` 1, 2, 3.
  - `a fresh object runs the baseline`: on an empty database, `migrateWithBaseline(..., '0001_baseline')` → `users`, `changes` and `app_things` exist, `users.nickname` exists, 3 journal rows.
  - `marks the baseline on a legacy object and keeps its rows`: exec `0000_app`, record `(‘’, 1)`, exec `LEGACY_HOST_IDENTITY_DDL` + `LEGACY_KERNEL_CHANGES_DDL`, insert one user and one team → helper → the user and team rows are unchanged, `nickname` exists, journal `created_at` values are `[1, 2, 3]`.
  - `upgrades an object behind on its own migrations`: as above, but with no journal at all and no `app_things` → after the helper `app_things` exists and the journal is `[1, 2, 3]`.
  - `second start changes nothing`: the helper twice on the legacy object → the journal still has 3 rows.
  - `unknown baseline tag throws`: `rejects.toThrow('unknown baseline nope')`.
- [ ] **Step 2: Run them.** Run: `npm test -w @nrvo/host -- migrate`
      Expected: FAIL (`migrateWithBaseline` not exported).
- [ ] **Step 3: Generate the host test sets and implement.** `drizzle.config.ts` takes `HOST_DB=account|team`, like Factory's: account → `schema: ['./src/schema.ts', '../kernel/src/schema.ts']`, `out: './test/drizzle/account'`; team → `schema: ['../kernel/src/schema.ts', './test/notes.schema.ts']` (move the notes table from `NOTES_DDL` in `test/ops.ts` into a Drizzle definition, same columns). Add a `db:generate` script for both and run it. Write `src/migrate.ts` and `src/testing.ts`. Remove the DDL calls from both base constructors. `TestAccountObject.migrate` and `TestTeamObject.migrate` call `migrate(this.db, <their set>)`.
- [ ] **Step 4: Replace the schema test.** `schema.test.ts` becomes `the generated host baseline equals the legacy DDL`. In two fresh objects (the account namespace, after dropping every table the constructor made), exec the legacy DDL in one and the generated account `0000` SQL in the other. Then `expect(schemaSnapshot(a)).toEqual(schemaSnapshot(b))`. It must cover `team_one_owner` (`partial: 1`, unique) and the `changes_scope` check. If they differ, apply the Global Constraints rule.
- [ ] **Step 5: Run the host suite.** Run: `npm test -w @nrvo/host`
      Expected: all pass, the 5 new tests and the comparison included.
- [ ] **Step 6: Docs and commit.** `packages/host/CLAUDE.md` and `packages/kernel/CLAUDE.md` say that host and kernel tables come from their schema files through each app's migration sets: a change to them regenerates every Workers app's sets, and `migrateWithBaseline` exists only for objects created before generated migrations.

  ```bash
  git add packages/kernel packages/host
  git commit -m "Host and kernel: tables from generated migrations, with a baseline for DDL-created objects"
  ```

### Task 3: Factory on the new migrations

**Files:**

- Modify: `workers/factory/drizzle.config.ts`, `workers/factory/drizzle/account/` and `drizzle/team/` (new generated baselines only), `workers/factory/src/objects/account.ts`, `workers/factory/src/objects/team.ts`, `workers/factory/README.md` (any sentence saying the host creates its own tables)
- Create: `workers/factory/src/objects/upgrade.test.ts`

**Interfaces:**

- Consumes: `migrateWithBaseline`, `LEGACY_*_DDL`, `schemaSnapshot` (Task 2).
- Produces: `ACCOUNT_BASELINE = '0003_<generated name>'` and `TEAM_BASELINE = '0002_<generated name>'`, exported from the object files.

- [ ] **Step 1: Write the failing tests** in `upgrade.test.ts`. Each builds a legacy object inside `runInDurableObject`: drop every table and `__drizzle_migrations`, then exec Factory's pre-baseline migrations (account `0000`–`0002`, team `0000`–`0001`) and journal them with their `when`, the way the old migrator did. Exec the legacy DDL (account: host + kernel; team: kernel), insert data, then call `instance.migrate()`.
  - `an account object made by the old code keeps its users, teams and installations`: a user, a team with an owner member, an installation row → after `migrate()` all three are unchanged, `instance.roleIn(user, team)` is `'owner'`, the journal's last `created_at` is the baseline's `when`.
  - `a team object made by the old code keeps its cards and change log`: a repo, a card and a `changes` row → unchanged after `migrate()`.
  - `a fresh account object matches an upgraded one`: `schemaSnapshot` of a fresh account object equals that of the upgraded one from the first test.
- [ ] **Step 2: Run them.** Run: `npm test -w @nrvo/factory -- upgrade`
      Expected: FAIL (the baseline constants are not exported, or the host tables are missing on fresh objects).
- [ ] **Step 3: Include the host and kernel schemas and generate.** Account `schema: ['./src/schema/account.ts', '../../packages/host/src/schema.ts', '../../packages/kernel/src/schema.ts']`; team `schema: ['./src/schema/team.ts', '../../packages/kernel/src/schema.ts']`. Fix the config's header comment. Run `npm run db:generate -w @nrvo/factory`.
      Expected: exactly one new file per set (`drizzle/account/0003_*.sql` creating the host tables and `changes`; `drizzle/team/0002_*.sql` creating `changes`), and no change to the existing `.sql` files (`git diff --stat workers/factory/drizzle` shows only the new files, journals and snapshots).
- [ ] **Step 4: Use the helper.** `AccountObject.migrate()` → `migrateWithBaseline(this.db, this.ctx.storage, migrations, ACCOUNT_BASELINE)`; the same for `TeamObject` with `TEAM_BASELINE`.
- [ ] **Step 5: Run the Factory suite.** Run: `npm test -w @nrvo/factory`
      Expected: all pass (169 before this plan, plus the 3 new tests).
- [ ] **Step 6: Upgrade the local daemon.** Build and deploy with the command in Factory's README (the local daemon at `FACTORY_PUBLIC_URL`). Then run `node workers/factory/scripts/smoke-claim-signal.mjs --url $URL`, and call `mcp__factory__teams_list` / `cards_list` through the connected MCP.
      Expected: smoke PASS for both cases, and the existing teams and cards (including the `smoke-factory-2` card) are still listed.
- [ ] **Step 7: Commit.**

  ```bash
  git add workers/factory
  git commit -m "Factory: host and kernel tables in its migration sets, upgrading DDL-created objects"
  ```

### Task 4: Shared consent screen in `@nrvo/ui`; Study switches to it

**Files:**

- Create: `packages/ui/src/oauth/consent.tsx`, `packages/ui/src/oauth/consent.test.tsx`
- Modify: `packages/ui/src/index.ts` (export it), `packages/ui/CLAUDE.md` (one line naming it), `apps/study/web/src/App.tsx`
- Delete: `apps/study/web/src/ConsentScreen.tsx`

**Interfaces:**

- Produces, from `@nrvo/ui`:
  - `interface ConsentRequest { clientName: string; redirectHost: string; scope: string; expiresAt: string }`
  - `class ConsentError extends Error { code: string }`
  - `consentApi<T>(path: string, init?: RequestInit): Promise<T>`: fetches `/api/oauth/requests/<path>` with same-origin credentials and a JSON content type. It unwraps `{ok:true,data}`, throws `ConsentError(code, message)` on `{ok:false,error}`, and throws `ConsentError('network', 'Unexpected response (<status>).')` on a body that is not JSON. On a fetch rejection it throws `ConsentError('network', "Couldn't reach the server. Check your connection and try again.")`.
  - `interface ConsentCopy { appName: string; access: string; footer: string }`
  - `ConsentPanel(props: { state: { kind: 'problem'; message: string } | { kind: 'loading' } | { kind: 'ready'; request: ConsentRequest; user: { name: string; email: string } }; copy: ConsentCopy; deciding: 'approve' | 'deny' | null; error: string | null; onDecide: (approve: boolean) => void })`: pure, Study's markup.
  - `ConsentScreen(props: { user: { name: string; email: string } | null; copy: ConsentCopy })`: reads `request` from `location.search`, loads it with `consentApi` (`useEffect`/`useState`; `@nrvo/ui` has no react-query), posts the decision, `window.location.assign(redirectTo)`.

Exact copy, from Study's screen: the title is `Connect an agent`. The heading is `{clientName} wants to access {appName} as you`. The body is `It will act as <span class="text-si-fg">{name || email}</span>, with exactly your access: {access}`. The rows are `Returns to` and `Scope` (`—` when empty). Then comes `{footer}`. The buttons are `Approve`/`Approving…` and `Deny`/`Denying…`, then `Signed in as {email}`. The problems are `This link is missing its authorization request.` or the error message, each followed by `Start connecting again from your app.` The loading text is `Loading request…`.

Study's copy (verbatim from the current screen):

- `access`: `it can read your spaces and documents, propose documents and sources, and write wiki pages. Approving sources and documents, skill approval and exports stay with you in this app.`
- `footer`: `Every change it makes is logged under your name and can be undone from a space’s recent changes. Revoke access any time under Connect an agent.`

- [ ] **Step 1: Write the failing tests** (`renderToStaticMarkup`, as in `primitives.test.tsx`; `vi.stubGlobal('fetch', …)` for `consentApi`):
  - `ready shows client, app, user, return host and scope`: the HTML contains `Claude wants to access Study as you`, `Ada`, `claude.ai`, `mcp`, `Approve`, `Deny`, `Signed in as ada@example.com`.
  - `an empty scope shows a dash`.
  - `a problem shows the message and how to start again`: it contains the message and `Start connecting again from your app.`, and no `Approve`.
  - `deciding disables both buttons and labels the choice`: `Approving…`, and two `disabled` attributes.
  - `consentApi unwraps data`, `consentApi throws the server's code`, `consentApi reports a network failure` (fetch rejects → code `network`).
- [ ] **Step 2: Run them.** Run: `npm test -w @nrvo/ui -- consent`
      Expected: FAIL (module not found).
- [ ] **Step 3: Implement `consent.tsx`** from Study's `ConsentScreen.tsx`, generalized by `copy` only.
- [ ] **Step 4: Run them.** Run: `npm test -w @nrvo/ui`
      Expected: all pass.
- [ ] **Step 5: Switch Study.** In `App.tsx`, the `/oauth/consent` route renders `<ConsentScreen user={me.data?.user ?? null} copy={STUDY_CONSENT} />`, with `STUDY_CONSENT` holding the copy above. Delete the old file.
      Run: `npm run build -w @nrvo/study-web && npm test -w @nrvo/study-server`
      Expected: build succeeds and the suite passes (the server is unchanged).
- [ ] **Step 6: Commit.**

  ```bash
  git add packages/ui apps/study/web
  git commit -m "UI: the OAuth consent screen, shared; Study uses it"
  ```

### Task 5: Factory's consent page and an OAuth smoke check

**Files:**

- Modify: `workers/factory/web/src/App.tsx`, `workers/factory/README.md` (section "Agents"; smoke checks list), `workers/factory/ARCHITECTURE.md` (wherever it says OAuth clients cannot connect)
- Create: `workers/factory/scripts/smoke-oauth.mjs`

**Interfaces:**

- Consumes: `ConsentScreen`, `ConsentCopy` (Task 4).

Factory's copy:

- `access`: `it can see your teams' boards, claim and move cards, register orchestrators and leads, and get GitHub tokens for its leads. Approving held requests, connecting GitHub and managing teams and tokens stay with you in this app.`
- `footer`: `Every change it makes is logged under your name. Revoke access any time under Setup, in Personal access tokens.` (If OAuth grants do not appear in that list, say where they are revoked instead, and ledger a ruling.)

- [ ] **Step 1: Route it.** Inside `Gate`'s `<Switch>`, before the catch-all `<Route>`, add `<Route path="/oauth/consent">` rendering `<ConsentScreen user={…me…} copy={FACTORY_CONSENT} />`, outside the team `Shell`, as a page of its own. `Gate` still shows `SignIn` first when signed out, and `SignIn`'s `return=` keeps `/oauth/consent?request=…`.
      Run: `npm run build -w @nrvo/factory`
      Expected: build succeeds.
- [ ] **Step 2: Write `smoke-oauth.mjs`** (`--url`, the dev-login flow of `smoke-claim-signal.mjs` for `smoke-oauth@example.com`). It exits 0 with `PASS` lines, or 1 on the first `FAIL`:
  1. `POST /oauth/register` with redirect `http://127.0.0.1:9/cb` → `client_id`.
  2. `GET /oauth/authorize` (PKCE S256, `resource=<url>/mcp`, with the session cookie, `redirect: 'manual'`) → `Location` starts with `<url>/oauth/consent?request=`.
  3. `GET` that consent URL → 200 `text/html` (the SPA serves the page).
  4. `GET /api/oauth/requests/<id>` → `clientName` matches the registered name.
  5. `POST …/decision {approve:true}` → `redirectTo` carries `code` and the state.
  6. `POST /oauth/token` → `access_token`.
  7. MCP `initialize`, then `tools/list` with `Bearer <access_token>` → it includes `cards_list` and no web-only tool (`tokens_list`).
- [ ] **Step 3: Deploy and run it.** Deploy with the README command, then run: `node workers/factory/scripts/smoke-oauth.mjs --url $URL`
      Expected: 7 PASS lines, exit 0. Then open `$URL/oauth/consent?request=<a fresh id from step 2 of a rerun>` in a signed-in browser and check that the page shows Factory's copy.
- [ ] **Step 4: Docs.** README "Agents": agents connect with OAuth (MCP clients that sign in, such as claude.ai connectors) or a personal access token. Replace the "do not work yet" sentence, and add the smoke script to the smoke checks list. Update ARCHITECTURE the same way.
- [ ] **Step 5: Run the suite and commit.** Run: `npm test -w @nrvo/factory && npx biome check workers/factory packages/ui packages/host packages/kernel apps/study/web`
      Expected: pass, and no Biome errors.

  ```bash
  git add workers/factory
  git commit -m "Factory: the OAuth consent page, so MCP clients can sign in with OAuth"
  ```

## Closing checks

- `npm test -w @nrvo/kernel && npm test -w @nrvo/host && npm test -w @nrvo/factory && npm test -w @nrvo/ui`: all pass.
- `git diff --diff-filter=MD --name-only 734f6a6 -- '*.sql'`: empty (no generated migration edited or deleted).
- AutoLogger untouched: `git diff --stat 734f6a6 -- apps/autologger` is empty.
