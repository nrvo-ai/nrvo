# Factory Lockdown Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Factory accepts GitHub deliveries and installation claims only from allowlisted installation accounts and senders, dropping everything else before it is stored.

**Architecture:** Two allowlists parsed in `env.ts`; a pure `acceptDelivery` check in `github/webhook.ts` runs before the delivery row and job are inserted; `github/setup.ts` refuses claims on accounts off the list. The worker's trusted-author gate stays unchanged.

**Tech Stack:** TypeScript on Node type stripping (erasable syntax only, `.ts` relative imports), Hono app via `createApp()`, Drizzle + real Postgres, Vitest, React web (`apps/factory/web`).

**Spec:** `docs/superpowers/specs/2026-12-14-factory-lockdown-design.md`

## Global Constraints

- Settings: `FACTORY_GITHUB_ACCOUNTS` (installation account logins) and `FACTORY_GITHUB_USERS` (sender logins); comma lists, trimmed, case-insensitive; `*` means no restriction.
- Production (`NODE_ENV=production`): both required, Factory refuses to start without them. Development/tests: unset means `*`.
- Allowed sender = in `FACTORY_GITHUB_USERS`, or `${GITHUB_APP_SLUG}[bot]`, or the event is `check_suite`. Missing sender: dropped.
- Delivery with no `installation.account.login`: accepted only when the accounts list is `*`.
- Dropped delivery: `202 { ok: true, ignored: true }`, writes nothing (no `webhook_deliveries` row, no job).
- Claim on an account off the list: redirect `/setup?error=account`; web text `Factory doesn't accept installations on this GitHub account.` (The spec suggested naming the list; the web doesn't know it, and naming it would tell strangers which account is allowed.)
- Run tests with `TEST_DATABASE_URL=postgres://autologger:autologger@localhost:54329/lockdown npm test -w @nrvo/factory-server`.

## Review Focus

- Login case: `KWCantrell` as sender must match `kwcantrell` in the list — test in Task 1.
- A delivery whose sender is the App's bot but `GITHUB_APP_SLUG` is unset must not let `[bot]` (empty slug) through — test in Task 1.
- `installation` events (install/uninstall/suspend) from an allowed user on nrvo-ai must still be queued, or installs never register — test in Task 1.
- A duplicate of a dropped delivery, sent again later once allowed, must queue (nothing was recorded) — covered by "writes nothing" assertion in Task 1.
- Lists with stray spaces/empty items (`"nrvo-ai, "`) parse to `['nrvo-ai']` — test in Task 1.

---

### Task 1: Allowlists and the webhook gate

**Files:**

- Modify: `apps/factory/server/src/env.ts`
- Modify: `apps/factory/server/src/github/webhook.ts`
- Test: `apps/factory/server/src/github/webhook.test.ts`

**Interfaces:**

- Produces: `export type Allowlist = readonly string[] | '*'` and `export function allowlist(name: string, raw: string | undefined, prod: boolean): Allowlist` in `env.ts`; `env.github.accounts: Allowlist`, `env.github.users: Allowlist`; `export const allows = (list: Allowlist, login: string) => boolean` in `env.ts` (case-insensitive, `'*'` → true, empty login → false unless `'*'`).
- Produces: `export function acceptDelivery(event: string, body: unknown): boolean` in `webhook.ts`.

- [ ] **Step 1: Write failing tests** in `webhook.test.ts`, a new `describe('lockdown')`. In `beforeEach` set `env.github.accounts = ['nrvo-ai']`, `env.github.users = ['kwcantrell']`, `env.github.appSlug = 'nrvo-factory'`; restore all three in `afterEach`. Bodies carry `installation: { id: 1, account: { login } }` and `sender: { login }`.
  - `allowlist('X', ' nrvo-ai, ,NRVO-AI2 ', false)` → `['nrvo-ai', 'nrvo-ai2']`; `allowlist('X', '*', true)` → `'*'`; `allowlist('X', undefined, false)` → `'*'`; `allowlist('X', undefined, true)` throws `/X is not set/`; `allowlist('X', ' ', true)` throws.
  - queued (202, one job): `issue_comment` from `KWCantrell` on `nrvo-ai`; `pull_request` from `nrvo-factory[bot]`; `check_suite` from `github-actions[bot]`; `installation` from `kwcantrell` on `NRVO-AI`.
  - dropped (202, `{ ok: true, ignored: true }`, `queued()` empty, `webhook_deliveries` has no row for the id): sender `someone`; account `other-org` with sender `kwcantrell`; no `sender`; no `installation.account`; sender `[bot]` with `env.github.appSlug = null`.
  - with both lists `'*'`: sender `someone` on `other-org` is queued; a body with no installation is queued.
  - a dropped delivery id, re-sent after `env.github.users = '*'`, is queued (not `duplicate`).

- [ ] **Step 2: Run, verify failure.** Run the test command; expected: failures on `allowlist` not exported and ignored deliveries being queued.

- [ ] **Step 3: Implement `allowlist`, `allows` and the two `env.github` fields** in `env.ts`. `allowlist` reuses `list()`; `'*'` if the trimmed raw is `*`, or raw is blank and `!prod`; blank and `prod` throws via the same message shape as `required` (`${name} is not set: …` naming `*` to accept any). Fields read `FACTORY_GITHUB_ACCOUNTS` / `FACTORY_GITHUB_USERS` with `isProd`. Type the fields as `Allowlist` so tests can assign.

- [ ] **Step 4: Implement `acceptDelivery`** in `webhook.ts` per Global Constraints, and call it in `handleGitHubWebhook` after the JSON parse, before the transaction; on false return `reply(202, { ok: true, ignored: true })`. Update the file's header comment: it checks who sent the delivery, nothing more.

- [ ] **Step 5: Run the whole Factory server suite; expect all pass** (existing tests run with lists `'*'` because vitest doesn't set them).

- [ ] **Step 6: Commit** `Factory: drop deliveries from other accounts and senders at the webhook`.

### Task 2: Refuse claims on other accounts

**Files:**

- Modify: `apps/factory/server/src/github/setup.ts`
- Modify: `apps/factory/web/src/screens/Setup.tsx` (`INSTALL_ERRORS`)
- Test: `apps/factory/server/src/installations.test.ts`

**Interfaces:**

- Consumes: `env.github.accounts`, `allows` from Task 1.

- [ ] **Step 1: Write failing test** `refuses an installation on an account off FACTORY_GITHUB_ACCOUNTS`: set `env.github.accounts = ['nrvo-ai']` (restore after); admin fixture as in "claims an installation for an org admin" (fake account login is `acme`); expect `where(res)` `'/setup?error=account'`, `installations` and `repos` for `'42'` empty. Second case in the same test: `['ACME']` claims (`/setup?installed=42`).

- [ ] **Step 2: Run, verify it fails** (gets `installed=42`).

- [ ] **Step 3: Implement.** Add `'account'` to `refuse`'s union; after `info = await gh.getInstallation(...)` succeeds and before the transaction, `if (!allows(env.github.accounts, info.accountLogin)) return refuse('account')`. Add `account: "Factory doesn't accept installations on this GitHub account."` to `INSTALL_ERRORS`.

- [ ] **Step 4: Run server suite and `npm run build -w @nrvo/factory-web`; expect pass.**

- [ ] **Step 5: Commit** `Factory: refuse installation claims on accounts off the allowlist`.

### Task 3: Config and docs

**Files:**

- Modify: `apps/factory/compose.yaml` (env block: `FACTORY_GITHUB_ACCOUNTS: ${FACTORY_GITHUB_ACCOUNTS:?set FACTORY_GITHUB_ACCOUNTS, e.g. nrvo-ai (* for any)}` and the same for `FACTORY_GITHUB_USERS`)
- Modify: `.env.example` (two commented lines after `FACTORY_REQUIRE_APPROVAL`)
- Modify: `apps/factory/docs/deploy.md` (settings table rows; note that `*` opens up)
- Modify: `apps/factory/docs/factory.md` (trust section: the lockdown, what passes, where it is checked)
- Modify: `apps/factory/CLAUDE.md`, `apps/factory/ARCHITECTURE.md` (one line each: deliveries are allowlisted in the webhook before queuing)

- [ ] **Step 1: Make the edits.**
- [ ] **Step 2: Verify:** `docker compose -f apps/factory/compose.yaml config >/dev/null` fails naming `FACTORY_GITHUB_ACCOUNTS` when unset and passes when both are set (other required vars set to dummies); `npx biome check apps/factory docs/superpowers` clean.
- [ ] **Step 3: Commit** `Factory: document the lockdown allowlists`.
