# Platform on Workers + Factory Implementation Plan (plan 1 of 6)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run Nrvo's kernel and host on open-compute (Workers + SQLite Durable Objects) and move Factory onto them as the first app, deployed to the local open-compute instance.

**Architecture:** The Worker is a thin router. Identity, sign-in, OAuth, tokens and app-level ops live in one `AccountObject` Durable Object; each team's data, change log and inbox live in its own `TeamObject`. Ops declare their home; the router resolves the actor and their team role in `AccountObject`, then runs the op inside the home object, where one storage transaction holds the writes and their change-log entries. The Postgres platform is frozen as `@nrvo/kernel-pg` / `@nrvo/host-node` so Study and AutoLogger keep working until their own plans.

**Tech Stack:** TypeScript, npm workspaces, Hono on Workers, `drizzle-orm/durable-sqlite` + drizzle-kit (`driver: 'durable-sqlite'`), Cloudflare Workflows (`WorkflowEntrypoint`, `step.do`, `step.sleep`, `step.waitForEvent`), `cf` + `@cloudflare/vite-plugin` v2, `ocd cf deploy`, `@cloudflare/vitest-pool-workers`, `@modelcontextprotocol/sdk` (web-standard transport), PostHog (capture API over `fetch`; `posthog-js` in the web app), Biome.

**Spec:** `docs/superpowers/specs/2026-12-14-nrvo-on-open-compute-design.md`

**The six plans (this is 1):** 1 platform + Factory · 2 Study · 3 AutoLogger (removes `kernel-pg`/`host-node`, `services/stt|media|fetch`, Vectorize with Qwen3-Embedding-0.6B) · 4 Neo4j + skill catalog (removes `plugins/`) · 5 agent layer + `@nrvo/factory-runner` · 6 graph copy.

## Global Constraints

- Node ≥ 22, npm workspaces, erasable TypeScript only, Biome lint passes (`npm run lint`).
- Every Worker: `compatibilityDate: "2026-09-08"`, `compatibilityFlags: ["nodejs_compat"]`, config in `cloudflare.config.ts` (`cf/config`), Durable Objects exported with `exports.durableObject({ storage: "sqlite" })`.
- Deploy target: the system-scope open-compute daemon at `http://127.0.0.1:8787`, with `ocd cf deploy`.
- No module-level database handle anywhere in new code: Durable Object instances of one class may share an isolate. Every query goes through the `db` of the op context or of the object.
- Each write and its change-log entry commit in one storage transaction of the owning object; a failed op leaves no rows, no change entries and sends no messages.
- One Durable Object never reads another's storage; cross-object work is an RPC call to the owner.
- No data migration: Factory starts empty.
- Package names `@nrvo/<name>`. Workers never import each other; kernel never imports host, a module, or a Worker.
- Commits need a git identity on this machine (not yet configured — ask the user before the first commit).

## Review Focus

1. A member removed from a team keeps using an open MCP session → their next call answers `not_found` (role is read from `AccountObject` on every call, never cached in `TeamObject`). Test: Task 7 `removed member loses access at once`.
2. A card or lead id from team A sent by a member of team B, including a hand-edited id naming B's team → `not_found`, never A's data. Test: Task 4 `scoped id of another team is not found` and Task 7 `cross-team card id`.
3. An orchestrator's `inbox.wait` connection drops mid-wait (an `AbortSignal` cannot cross a Durable Object RPC call) → the waiter is still released at its deadline, and a message whose answer was lost is returned again by the next wait because it was never acked. Test: Task 8 `lost answer is redelivered` and `waiter released at deadline`.
4. GitHub redelivers the same webhook, or sends one for an installation not yet claimed → applied exactly once; the event's Workflow waits for the claim, then applies it; a Workflow that fails halfway resumes without redoing finished steps. Test: Task 9 `duplicate delivery applied once`, `unclaimed installation waits for the claim`, `retry does not repeat a finished step`.
5. An op throws after writing and recording → nothing persists, no realtime message, no after-commit task. Test: Task 3 `failed op leaves nothing`.

---

### Task 1: Freeze the Postgres platform as `kernel-pg` and `host-node`

**Files:**

- Move: `packages/kernel/` → `packages/kernel-pg/` (package `@nrvo/kernel-pg`), `packages/host/` → `packages/host-node/` (package `@nrvo/host-node`)
- Modify: every import of `@nrvo/kernel` / `@nrvo/host` and every `declare module '@nrvo/kernel'` in `apps/autologger`, `apps/study`, `apps/factory`, `packages/{knowledge,transcripts,media,documents,ui}`; their `package.json` dependencies; `biome.json` restricted-import names; `package-lock.json` (via `npm install`)

**Interfaces:**

- Produces: `@nrvo/kernel-pg`, `@nrvo/host-node`: the current platform, unchanged in behaviour. The names `@nrvo/kernel` and `@nrvo/host` are free for Tasks 2–5.

- [ ] **Step 1: Move the packages and rewrite the names** (`git mv`, then replace `@nrvo/kernel` → `@nrvo/kernel-pg` and `@nrvo/host` → `@nrvo/host-node` including subpath imports such as `@nrvo/kernel/contract` and `@nrvo/host/ws`).
- [ ] **Step 2: Verify nothing else changed**

Run: `npm install && npm run typecheck && npm run lint && npm test` (with the Postgres test database from `.github/workflows/ci.yml`)
Expected: all pass, the same test count as before the move.

- [ ] **Step 3: Commit** — `git commit -m "Freeze the Postgres platform as kernel-pg and host-node"`

---

### Task 2: Workers toolchain and the new kernel's base

**Files:**

- Create: `packages/kernel/package.json` (`@nrvo/kernel`, exports `.` and `./contract`), `packages/kernel/tsconfig.json`, `packages/kernel/vitest.config.ts`
- Create: `packages/kernel/src/{ids,errors,contract,register,index}.ts` — `ids`, `errors`, `contract` copied from `kernel-pg`; `register.ts` with SQLite types
- Create: `packages/kernel/test/env.d.ts`, `packages/kernel/test/worker.ts` (test-only Worker exporting a `TestObject` Durable Object)
- Test: `packages/kernel/test/base.test.ts`

**Interfaces:**

- Produces: `newId(prefix, length?)`, `newSecret(prefix)`, `sha256(value)`, `AppError`, `badRequest/notFound/forbidden/conflict/unavailable`, `Via`, `issuePath` (same signatures as `kernel-pg`); `type Db = DrizzleSqliteDODatabase<Record<string, unknown>>` (overridable through `Register['db']`), `Tx`, `OpInputs`, `OpName`, `OpParsed`, `OpResult`, `Names`, `ChangeEntity`, `BusMessage` (as in `kernel-pg/src/register.ts`, Db/Tx swapped).
- Test setup every later package copies: `vitest.config.ts` uses `defineWorkersConfig` with `poolOptions.workers.miniflare` (`compatibilityDate`, `compatibilityFlags: ['nodejs_compat']`, `durableObjects`, `workflows` as needed) and `main` pointing at the package's test Worker; no wrangler file.

- [ ] **Step 1: Write the failing test** `base.test.ts`: `newId('card')` matches `/^card_[0-9a-hjkmnp-tv-z]{14}$/`; `sha256('a')` equals `'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb'`; `notFound('Card')` has `code: 'not_found'` and message `'Card not found.'`; the test runs inside workerd (`typeof WebSocketPair !== 'undefined'`).
- [ ] **Step 2: Run** `npm test -w @nrvo/kernel` — Expected: FAIL (modules missing).
- [ ] **Step 3: Implement** the files above; add `@cloudflare/vitest-pool-workers`, `drizzle-orm`, `zod` to the package.
- [ ] **Step 4: Run** `npm test -w @nrvo/kernel && npm run typecheck -w @nrvo/kernel` — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "kernel: Workers package base and test pool"`

---

### Task 3: Ops registry, change log and scopes on Durable Object SQLite

**Files:**

- Create: `packages/kernel/src/op.ts` (port of `kernel-pg/src/op.ts`), `packages/kernel/src/schema.ts` (`changes` table only, `sqliteTable`), `packages/kernel/src/scopes.ts`, `packages/kernel/src/bus.ts`
- Modify: `packages/kernel/test/worker.ts` (TestObject registers two test ops and a scope kind)
- Test: `packages/kernel/test/op.test.ts` (port of `kernel-pg/src/kernel.test.ts` plus the cases below)

**Interfaces:**

- Consumes: Task 2 exports.
- Produces:
  - `interface OpEnv { db: Db; storage: DurableObjectStorage; bus: Bus; role?: TeamRole | null }` — what the hosting object passes in.
  - `executeOp<N>(env: OpEnv, name: N, rawInput: unknown, actor: Actor, surface: Surface, signal?: AbortSignal): Promise<OpResult<N>>` — same validation, alias, NUL and compact rules as `kernel-pg`.
  - `Ctx` as in `kernel-pg` plus `role: TeamRole | null` (the caller's role in the object's team, from the router); `defineOp`, `getOp`, `listOps`, `snapshot`, `fitCompact`, `opInputAliases`, `hasCompactOption` unchanged.
  - `OpDef.home?: (input: OpParsed<N>) => ObjectRef | null` — `null` or absent means the account object. `type ObjectRef = { kind: string; id: string }`.
  - `changes` table: same columns as `kernel-pg`'s, `at` as integer ms + a per-transaction sequence column `seq` so order within one op is kept.
  - `class Bus { publish(topic, message): void; subscribe(topic, fn): () => void; subscribeAll(fn): () => void }` — per object instance, in memory.
  - `registerScopeKind`, `requireScope`, `resolveScope`, `scopeAccess`, `atLeast`, `ScopeCtx = Pick<Ctx, 'actor' | 'db' | 'role'>`.
  - `type TeamRole = 'owner' | 'admin' | 'member'`.

- [ ] **Step 1: Port the kernel tests** to call `executeOp(env, …)` inside `TestObject` via `runInDurableObject`; add:
  - `failed op leaves nothing`: an op inserts a row, calls `ctx.record`, `ctx.publish`, `ctx.afterCommit`, then throws → table empty, `changes` empty, no bus message, after-commit task never ran.
  - `changes keep order within an op`: `recordMany` of 3 → `seq` 0,1,2 and listing by `(at, seq)` returns them in order.
  - `two objects do not share data`: ops interleaved on two `TestObject` ids each see only their own rows.
- [ ] **Step 2: Run** `npm test -w @nrvo/kernel` — Expected: FAIL.
- [ ] **Step 3: Implement.** Run the op body in `env.storage.transaction(async () => …)`; collect outbox and after-commit tasks as `kernel-pg` does and release them only after it resolves. Keep `kernel-pg`'s `changeHint` and `busSlimmer` hooks off (no NOTIFY; the bus is in-object).
- [ ] **Step 4: Run** `npm test -w @nrvo/kernel` — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "kernel: ops, change log and scopes on Durable Object SQLite"`

---

### Task 4: Revert and scoped ids

**Files:**

- Create: `packages/kernel/src/changes.ts` (port of `kernel-pg/src/changes.ts` to `SQLiteTable`), `packages/kernel/src/home.ts`
- Test: `packages/kernel/test/changes.test.ts`, `packages/kernel/test/home.test.ts`

**Interfaces:**

- Produces:
  - `registerChangeEntity`, `changeEntity`, `revive`, `pickFields`, `revertChange`, `recordRevert`, `ChangeRow` — `kernel-pg` signatures with `SQLiteTable` in place of `PgTable`.
  - `newScopedId(prefix: string, home: ObjectRef): string` → `${prefix}_${home.kind}.${home.id}.${random14}`; `homeOfId(id: string): ObjectRef | null` (null for unscoped ids).
  - `opHome(name: OpName, input: unknown): ObjectRef | null` — the op's `home(input)` after parsing.

- [ ] **Step 1: Write failing tests:** revert of create/update/delete restores the row and records a revert change in one group (port the cases of `kernel-pg` that cover `revertChange`); `homeOfId(newScopedId('card', {kind:'team', id:'team_abc'}))` deep-equals `{kind:'team', id:'team_abc'}`; `homeOfId('card_xyz')` is null; `scoped id of another team is not found`: an op homed by `homeOfId(input.cardId)` run in team B's object with team A's id → `not_found`.
- [ ] **Step 2: Run** — Expected: FAIL. **Step 3: Implement.** **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "kernel: revert and scoped ids"`

---

### Task 5: Host on Workers: account object, auth, router, MCP and RPC

**Files:**

- Create: `packages/host/package.json` (`@nrvo/host`), `packages/host/vitest.config.ts`
- Create: `packages/host/src/schema.ts` — identity tables as `sqliteTable` (users, auth_sessions, teams, team_members, team_invites, oauth_clients, oauth_requests, oauth_codes, api_tokens), columns as in `kernel-pg/src/schema.ts`
- Create (ported from `host-node`, global `db` replaced by the object's): `src/{auth,cookies,tokens,oauth,oauth-core,coerce,config,mcpConfig,github}.ts`
- Create: `src/account.ts` — `class AccountObjectBase extends DurableObject`
- Create: `src/router.ts`, `src/mcp.ts` (port; tool calls go through the router), `src/rpc.ts`, `src/worker.ts` (`createWorkerApp`)
- Test: ported `coerce`, `cookies`, `oauth-core`, `github` tests; new `test/router.test.ts`, `test/auth.test.ts`

**Interfaces:**

- Consumes: Tasks 3–4.
- Produces:
  - `abstract class AccountObjectBase<E> extends DurableObject<E>`: `fetch(req)` serves `/auth/*`, `/oauth/*` and token routes (the `host-node` Hono routes, running against this object's db); RPC methods `resolveActor(headers: [string,string][]): Promise<Actor | null>`, `roleIn(userId: string, teamId: string): Promise<TeamRole | null>` (superadmin → `'admin'`, as Factory's `teamRole` does today), `runOp(name, input, actor, surface): Promise<unknown>`; abstract `migrate(): void` called in the constructor under `blockConcurrencyWhile`; hook `onUserCreated(db, user)`.
  - `abstract class ScopedObjectBase<E> extends DurableObject<E>`: RPC `runOp(name, input, actor, role, surface)` → `executeOp({db, storage, bus, role}, …)`; abstract `migrate()`.
  - `routeOp(env: RouterEnv, name, input, actor, surface)` (no signal: it cannot cross RPC; long-polls end at their own deadline): `opHome` null → `ACCOUNT.runOp`; else `roleIn(actor.user.id, teamOf(home))` then the home object's `runOp`. `RouterEnv = { ACCOUNT: DurableObjectNamespace; objects: Record<string, DurableObjectNamespace>; teamOf(home: ObjectRef): Promise<string> }`.
  - `createWorkerApp(config: HostConfig & { env, assets?: Fetcher })` → `Hono` with security headers, `/auth|/oauth` forwarded to `AccountObject`, `/mcp`, `/api/rpc/:op`, `/healthz`, static assets fallback.
  - `appJwt(appId, privateKeyPem, now?)` unchanged in signature.

- [ ] **Step 1: Port the host tests and write new ones:** `auth.test.ts` — dev login creates a user and session cookie (prefix from config), `resolveActor` returns that user; PAT created by `mintPat` resolves with `via: 'mcp'`. `router.test.ts` — account op runs in `AccountObject`; team op runs in the home `TeamObject` with the caller's role; non-member → `not_found` before the object is called. `github.test.ts` — `appJwt` verifies with the matching public key inside workerd (if `node:crypto` `createSign` is missing there, implement with WebCrypto RS256 and convert PKCS#1 PEM to PKCS#8).
- [ ] **Step 2: Run** `npm test -w @nrvo/host` — Expected: FAIL.
- [ ] **Step 3: Implement** (Google sign-in through `arctic` as today; MCP via `WebStandardStreamableHTTPServerTransport`; no `ws`, no `@hono/node-server`).
- [ ] **Step 4: Run** `npm test -w @nrvo/host && npm run typecheck -w @nrvo/host` — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "host: account object, router, MCP and RPC on Workers"`

---

### Task 6: Factory Worker scaffold, schema and account ops

**Files:**

- Move: `apps/factory/` → `workers/factory/`; package `@nrvo/factory` (server and web in one package: `src/` Worker, `web/` SPA, export `./contract`); add `workers/*` to root `workspaces`
- Create: `workers/factory/cloudflare.config.ts` — Worker `factory`; exports `default`, `AccountObject`, `TeamObject` (sqlite); exports `GitHubEventFlow`, `PrCheckFlow` (`exports.workflow`); env `ACCOUNT`, `TEAM`, `GITHUB_EVENT_FLOW` (workflow `factory-github-event`), `PR_CHECK_FLOW` (workflow `factory-pr-check`), secrets as in today's `env.ts`
- Create: `workers/factory/vite.config.ts` (`cloudflare()` plugin, SPA root `web/`), `drizzle.config.ts` (`dialect: 'sqlite'`, `driver: 'durable-sqlite'`, two outputs: `drizzle/account`, `drizzle/team`)
- Modify: `src/schema.ts` → `sqliteTable`; account-side: `personal_teams`, `installations`, `install_states`, `webhook_deliveries`; team-side: `repos`, `orchestrators`, `cards`, `leads`, `messages`, `issue_links`, `pulls`
- Create: `src/objects/account.ts` (`AccountObject extends AccountObjectBase`, `onUserCreated` creates the personal team as `app.ts` does today), `src/objects/team.ts` (`TeamObject extends ScopedObjectBase`), `src/index.ts` (Worker entry), `src/test/helpers.ts` (`signUp`, `call`, `codeOf`, fresh objects per test instead of `resetDb`)
- Modify: `src/ops/account.ts` → homed in `AccountObject` (no `home`)
- Delete: `src/db.ts`, `src/migrate.ts`, `src/main.ts`, `src/worker.ts`, Postgres `drizzle/*.sql`
- Test: `src/account.test.ts` (ported)

**Interfaces:**

- Consumes: Task 5.
- Produces: `call(actor, op, input, surface?)` goes through `routeOp`; `TeamObject` keyed by `idFromName(teamId)`; `teamOf({kind:'team', id}) = id`; Factory entity ids for cards, leads, messages, orchestrators, repos are `newScopedId(prefix, {kind:'team', id: teamId})`.

- [ ] **Step 1: Port `account.test.ts`** to the new helpers, assertions unchanged.
- [ ] **Step 2: Run** `npm test -w @nrvo/factory -- account` — Expected: FAIL.
- [ ] **Step 3: Implement** the scaffold; generate both migration sets with `npx drizzle-kit generate`.
- [ ] **Step 4: Run** `npm test -w @nrvo/factory -- account && npm run typecheck -w @nrvo/factory` — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "factory: Worker scaffold, SQLite schema and account ops"`

---

### Task 7: Factory team ops

**Files:**

- Modify: `workers/factory/src/ops/{cards,installations,leads,orchestrators}.ts`, `src/scopes.ts` (team role from `ctx.role`, no `team_members` query), `src/agents.ts`; Postgres-only SQL (`for update`, `now()`, jsonb operators, arrays) rewritten for SQLite
- Test: ported `board.test.ts`, `installations.test.ts`, `leads.test.ts`, `agents.test.ts`, `revert.test.ts`, `factory.test.ts`

**Interfaces:**

- Consumes: Task 6.
- Produces: every op in these files has `home`: from `teamId` input → `{kind:'team', id: teamId}`; from a scoped entity id → `homeOfId(id)`. `installations.start` / `installations.list` read the account-side `installations` through `env.ACCOUNT` RPC `installationsOf(teamId)` and write `install_states` through `ACCOUNT.startInstall(teamId, userId)`.

- [ ] **Step 1: Port the six test files**, assertions unchanged, plus `removed member loses access at once` (member calls `cards.list` → ok; owner `teams.removeMember`; same member's next `cards.list` → `not_found`) and `cross-team card id` (team B member calls `cards.get` with team A's card id → `not_found`).
- [ ] **Step 2: Run** `npm test -w @nrvo/factory` — Expected: FAIL in the ported files.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test -w @nrvo/factory` — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "factory: team ops in TeamObject"`

---

### Task 8: Inbox long-poll inside the team object

**Files:**

- Modify: `workers/factory/src/ops/inbox.ts` (`watchInbox` subscribes to the object's `Bus`)
- Test: ported `src/inbox.test.ts`

**Interfaces:**

- Consumes: `Bus` (Task 3). No `AbortSignal` reaches the object (Task 5): each wait ends at `waitSec` (today's maximum stays).

- [ ] **Step 1: Port `inbox.test.ts`** plus `waiter released at deadline` (`inbox.wait` with `waitSec: 1` and no message → resolves empty after ~1 s, the object's `Bus` listener count is back to 0) and `lost answer is redelivered` (a message is returned by `inbox.wait`, not acked; the next `inbox.wait` returns it again at once).
- [ ] **Step 2: Run** — Expected: FAIL. **Step 3: Implement.** **Step 4: Run** `npm test -w @nrvo/factory -- inbox` — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "factory: inbox long-poll on the team object"`

---

### Task 9: GitHub webhooks, setup and PR checks as Workflows

**Files:**

- Create: `workers/factory/src/flows/github-event.ts` (`GitHubEventFlow`), `workers/factory/src/flows/pr-check.ts` (`PrCheckFlow`)
- Modify: `workers/factory/src/github/{webhook,setup,route,apply,api,repos,fake}.ts`; `src/objects/account.ts` (delivery store, claim waiters); `src/objects/team.ts` (`applyGitHubEvent`, `runPrCheck`)
- Test: ported `github/webhook.test.ts`, `github/route.test.ts`, `github/apply.test.ts`, `github/api.test.ts`; new `flows/flows.test.ts`

**Interfaces:**

- Consumes: Tasks 6–7.
- Produces:
  - `POST /hooks/github`: verify `X-Hub-Signature-256`; `ACCOUNT.recordDelivery(deliveryId, event, payload)` stores the payload in `webhook_deliveries` and returns false when the id was seen (answer 202, nothing started); else `GITHUB_EVENT_FLOW.create({ id: deliveryId, params: { deliveryId } })` (the payload stays in the account object: GitHub sends up to 25 MB, too large for Workflow params); answer 202.
  - `GitHubEventFlow.run(event, step)`, steps in order:
    1. `step.do('team')` → `ACCOUNT.teamOfInstallation(installationId)` (installation id read from the stored delivery).
    2. If null: `step.do('await claim')` → `ACCOUNT.awaitClaim(installationId, instanceId)`; then `step.waitForEvent('claimed', { type: 'installation-claimed', timeout: '7 days' })` → `{ teamId }`. Timeout ends the instance (event dropped, as an unclaimed installation's events are today).
    3. `step.do('apply', { retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' } })` → `TEAM.get(idFromName(teamId)).applyGitHubEvent(deliveryId)`; the team object loads the payload with `ACCOUNT.delivery(deliveryId)`. `PermanentError` is rethrown as `NonRetryableError`.
    4. When apply asks for a PR check: `step.do('schedule check')` → `PR_CHECK_FLOW.create({ params: { teamId, pullId } })`.
  - `PrCheckFlow.run`: `step.sleep('wait', delay)` (today's pr_check delay) then `step.do('check', { retries: { limit: 3 } })` → `TeamObject.runPrCheck(pullId)`.
  - Claiming (`/github/setup`) calls `ACCOUNT.claim(...)`, which returns the waiting instance ids; the route sends each `GITHUB_EVENT_FLOW.get(id).sendEvent({ type: 'installation-claimed', payload: { teamId } })`.
  - `applyGitHubEvent` is idempotent per `deliveryId` (the team object records applied delivery ids), so a step retried after a partial run never applies twice.

- [ ] **Step 1: Port the four test files**, assertions unchanged, and write `flows.test.ts`: `duplicate delivery applied once` (same delivery posted twice → one card change); `unclaimed installation waits for the claim` (event before claim → no card change, instance waiting; claim → the card change appears once); `retry does not repeat a finished step` (apply fails once then succeeds → `teamOfInstallation` called once, one card change); `permanent error is not retried` (apply throws `PermanentError` → instance errored, apply called once); `pr check runs after its delay`.
- [ ] **Step 2: Run** `npm test -w @nrvo/factory` — Expected: FAIL in the new and ported files.
- [ ] **Step 3: Implement.** Use the Workflows test helpers of `@cloudflare/vitest-pool-workers` (`introspectWorkflowInstance`, skipping sleeps) for the flow tests.
- [ ] **Step 4: Run** `npm test -w @nrvo/factory` — Expected: PASS (all Factory tests).
- [ ] **Step 5: Commit** — `git commit -m "factory: GitHub events and PR checks as Workflows"`

---

### Task 10: Web app, build and deploy to the local open-compute instance

**Files:**

- Modify: `workers/factory/web/` (API base unchanged: `/api/rpc`), `workers/factory/package.json` scripts: `dev` (`cf dev`), `build` (`cf build --mode production`), `deploy` (`ocd cf deploy --prebuilt --mode production`), `typecheck` (`cf workers types --mode production && tsc --noEmit`)
- Modify: `src/seed.ts` → an admin-only RPC `dev.seed` available when `DEV_LOGIN=1`
- Create: `workers/factory/README.md` (secrets to set, deploy and seed commands)

- [ ] **Step 1: Build** `npm run build -w @nrvo/factory` — Expected: Worker bundle and `web` assets, no errors.
- [ ] **Step 2: Deploy** (ask the user first) `npm run deploy -w @nrvo/factory` — Expected: `ocd` reports the deployment; `curl -s http://127.0.0.1:8787/healthz` (with the Worker's route) returns `{"ok":true}`.
- [ ] **Step 3: Smoke test by hand:** dev login, create a team, create a card, see it on the board; `claude mcp add` the `/mcp` URL with a PAT and call `cards_list`.
- [ ] **Step 4: Commit** — `git commit -m "factory: build and deploy on open-compute"`

---

### Task 11: Boundaries, CI and docs

**Files:**

- Modify: `biome.json` — rules for `packages/kernel/**` (imports only its own files, `zod`, `drizzle-orm`, `cloudflare:workers`), `packages/host/**` (kernel only, no module, no Worker), `workers/**` (no other Worker); `kernel-pg`/`host-node` rules kept
- Modify: `.github/workflows/ci.yml` — Workers tests need no Postgres; build `@nrvo/factory` instead of `@nrvo/factory-web`
- Modify: `ARCHITECTURE.md` (Layout: `packages/kernel`, `packages/host`, `packages/kernel-pg`, `packages/host-node`, `workers/factory`; Decisions table rows for Factory), `CLAUDE.md`, `workers/factory/ARCHITECTURE.md`, `workers/factory/CLAUDE.md`, `docs/developers/new-app.md` (new apps start on Workers)

- [ ] **Step 1: Add a deliberate violation** (`packages/kernel/src/op.ts` importing `@nrvo/host`) and run `npm run lint` — Expected: FAIL naming the rule. Remove it.
- [ ] **Step 2: Run** `npm run lint && npm run typecheck && npm test` — Expected: PASS for all workspaces.
- [ ] **Step 3: Commit** — `git commit -m "Boundaries, CI and docs for the Workers platform"`

---

### Task 12: PostHog: op events, Worker errors and web analytics

**Files:**

- Create: `packages/host/src/analytics.ts`
- Modify: `packages/host/src/router.ts` (report each op), `packages/host/src/worker.ts` (report uncaught errors; expose the web config in `/api/capabilities`)
- Modify: `workers/factory/cloudflare.config.ts` (secret `POSTHOG_KEY`, text `POSTHOG_HOST` default `https://us.i.posthog.com`), `workers/factory/web/src/` (init, identify, reset), `workers/factory/package.json` (`posthog-js`)
- Test: `packages/host/test/analytics.test.ts`

**Interfaces:**

- Consumes: `routeOp`, `createWorkerApp` (Task 5); Factory web sign-in state (Task 10).
- Produces:
  - `interface OpEvent { app: string; op: string; surface: Surface; via: Via; clientName: string | null; userId: string; durationMs: number; ok: boolean; errorCode: string | null }`
  - `createAnalytics(config: { key?: string; host: string; app: string }, waitUntil: (p: Promise<unknown>) => void): Analytics` with `opRan(e: OpEvent): void` and `exception(err: unknown, context: { op?: string; userId?: string }): void`.
  - Events: `op_ran` (properties exactly the `OpEvent` fields; `distinct_id` = `userId`) and `$exception` (`$exception_message`, `$exception_type`, `op`). Sent with `fetch` to `${host}/batch/` inside `waitUntil` (no `posthog-node`: it batches for long-lived processes).
  - `/api/capabilities` gains `posthog: { key: string; host: string } | null`.
  - Web: `posthog.init(key, { api_host: host, person_profiles: 'identified_only', capture_pageview: 'history_change', disable_session_recording: true })`; `identify(user.id)` once signed in; `reset()` on sign-out; nothing loaded when `posthog` is null.

- [ ] **Step 1: Write the failing tests** in `analytics.test.ts` (stub `fetch`):
  - `no key sends nothing`: analytics built without `key`, an op runs → `fetch` never called.
  - `op event carries only the allowed fields`: a successful op with a `cardId` input → one `op_ran` whose property keys equal exactly the `OpEvent` keys, and no input value appears anywhere in the request body.
  - `failed op reports its code`: a non-member calls a team op → `ok: false`, `errorCode: 'not_found'`.
  - `analytics failure never fails the op`: `fetch` rejects → the op still returns its result.
  - `internal error becomes an exception event`: an op throwing a non-`AppError` → one `$exception` with `op` set.
- [ ] **Step 2: Run** `npm test -w @nrvo/host -- analytics` — Expected: FAIL.
- [ ] **Step 3: Implement**, then the Factory web init and the config.
- [ ] **Step 4: Run** `npm test -w @nrvo/host && npm run build -w @nrvo/factory` — Expected: PASS; the built web bundle contains no PostHog key (it arrives from `/api/capabilities` at run time).
- [ ] **Step 5: Commit** — `git commit -m "PostHog: op events, Worker errors and web analytics"`
