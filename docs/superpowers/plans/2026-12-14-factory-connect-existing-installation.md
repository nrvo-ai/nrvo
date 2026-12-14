# Connect an Existing GitHub App Installation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A team admin connects a GitHub App installation that already exists on an account they administer, from Setup, without reinstalling.

**Architecture:** A new web op returns GitHub's sign-in URL with a single-use "connect" state. GitHub returns to the existing `GET /github/setup` with a code and no `installation_id`; that route lists the person's installations of the App, keeps the unclaimed ones they administer, and runs the existing claim steps (now one shared function) when exactly one remains.

**Tech Stack:** Cloudflare Workers + SQLite Durable Objects (drizzle), `@nrvo/kernel` ops, zod contract, React on `@nrvo/ui`, vitest Workers pool.

**Spec:** `docs/superpowers/specs/2026-12-14-factory-connect-existing-installation-design.md`

## Global Constraints

- Read `workers/factory/CLAUDE.md` first. New behaviour is an op; the only non-op routes stay `POST /hooks/github` and `GET /github/setup`.
- `installations.connect` is web-only (`surfaces: ['web']`), needs `manage` on the team, and adds nothing to the MCP catalog (the pinned catalog test must stay unchanged).
- The person's GitHub user token is never stored or logged, not even between the two steps.
- Nothing lists installations before GitHub has said which accounts the signed-in person administers.
- Install states stay single use, 15 minutes (`STATE_TTL_MS`), bound to the team and person.
- Schema change in `src/schema/account.ts`, then `npm run db:generate -w @nrvo/factory`; never edit generated migrations.
- Erasable TypeScript only; relative imports end in `.ts`.

## Review Focus

- A connect state arriving with an `installation_id` (or an install state without one) must be refused as `expired`, never claim. Test in Task 3.
- The account-login filter must match case-insensitively (`NRVO-AI` vs `nrvo-ai`). Test in Task 3.
- An installation this team already owns is not offered again: with nothing else, the answer is `none_to_connect`. Test in Task 3.
- GitHub refusing the code still answers `not_admin`; GitHub down still answers `github`, and nothing is claimed. Test in Task 3.
- `?choose=` carries only logins the person administers, URL-encoded, and the Setup page renders them as text (never HTML). Test in Task 3 (route); Task 4 renders with React text nodes.

---

### Task 1: Connect states and the `installations.connect` op

**Files:**

- Modify: `workers/factory/src/schema/account.ts` (`installStates`)
- Generate: `workers/factory/drizzle/account/*` (via `npm run db:generate -w @nrvo/factory`)
- Modify: `workers/factory/src/contract.ts` (input and output of `installations.connect`)
- Modify: `workers/factory/src/ops/installations.ts`
- Test: `workers/factory/src/installations.test.ts`

**Interfaces:**

- Produces: `installStates` columns `kind: text('kind', { enum: ['install', 'connect'] }).notNull().default('install')` and `accountLogin: text('account_login')` (nullable). `InstallStateRow` (account.ts) carries both.
- Produces: op `installations.connect`, input `{ teamId: Id, accountLogin?: string (1..100, /^[A-Za-z0-9-]+$/) }`, output `{ connectUrl: string }` = `https://github.com/login/oauth/authorize?client_id=<GITHUB_APP_CLIENT_ID>&state=<state>` (no `redirect_uri`: GitHub uses the App's callback URL, `/github/setup`).
- `installations.start` writes `kind: 'install'` explicitly.

- [ ] **Step 1: Write the failing test** `it('connect: an admin gets a GitHub sign-in URL carrying a single-use connect state')`: as a team owner, `call(actor, 'installations.connect', { teamId, accountLogin: 'nrvo-ai' })` returns a URL whose origin+path is `https://github.com/login/oauth/authorize`, with `client_id` equal to the configured client id (set it with `setAccountSetting('GITHUB_APP_CLIENT_ID', 'Iv-test')`) and a `state` starting `fis_`; the `installStates` row for that state has `kind: 'connect'`, `accountLogin: 'nrvo-ai'`, the team and user. A plain member gets `not_found`; with no client id configured the op answers `unavailable`. `installations.connect` is absent from `mcpTools` (follow the existing internal-op catalog test).
- [ ] **Step 2: Run it to see it fail:** `npx vitest run src/installations.test.ts -t connect` (in `workers/factory`). Expected: FAIL, unknown op.
- [ ] **Step 3: Add the columns, generate the migration, add the contract entries and the op.** The op mirrors `installations.start` (`prepare` reads `settings(...).github.clientId`).
- [ ] **Step 4: Run the file:** `npx vitest run src/installations.test.ts`. Expected: all PASS.
- [ ] **Step 5: Commit** `factory: installations.connect starts a sign-in for an existing installation` (schema, migration, contract, op, test).

### Task 2: List the person's installations

**Files:**

- Modify: `workers/factory/src/github/api.ts` (`GitHubApi`, `createGitHubApi`)
- Modify: `workers/factory/src/github/fake.ts`
- Test: `workers/factory/src/github/api.test.ts`

**Interfaces:**

- Produces: `GitHubApi.listUserInstallations(userToken: string): Promise<{ id: string; accountLogin: string; accountType: 'User' | 'Organization' }[]>`: `GET {apiUrl}/user/installations?per_page=100&page=N` with `Bearer <userToken>`, paged up to `LIST_PAGE_LIMIT` like `listInstallationRepos`; reads `installations[].id` and `.account.{login,type}`.
- Produces (fake): `userInstallations: Map<string /* userToken */, { id; accountLogin; accountType }[]>`; `listUserInstallations` records the call and returns the map's entry or `[]`.

- [ ] **Step 1: Write the failing test** `it('listUserInstallations pages /user/installations with the user token')`: a stubbed fetch answers page 1 with 100 installations and page 2 with one; the result has 101 entries (`{ id: '1', accountLogin: 'acme', accountType: 'Organization' }` first), the requests carry `Authorization: Bearer utok` and `User-Agent: USER_AGENT`, and URLs end `page=1` then `page=2`.
- [ ] **Step 2: Run it to see it fail:** `npx vitest run src/github/api.test.ts`. Expected: FAIL, not a function.
- [ ] **Step 3: Implement it in `api.ts` and the fake in `fake.ts`.**
- [ ] **Step 4: Run:** `npx vitest run src/github`. Expected: all PASS.
- [ ] **Step 5: Commit** `factory: the GitHub client lists a person's installations of the App`.

### Task 3: `/github/setup` finishes a connect

**Files:**

- Modify: `workers/factory/src/github/setup.ts`
- Test: `workers/factory/src/installations.test.ts`

**Interfaces:**

- Consumes: Task 1's state `kind`/`accountLogin`; Task 2's `listUserInstallations`; existing `userAdministers`, `getInstallation`, `listInstallationRepos`, `AccountObject.teamOfInstallation`, `claimInstallation`, `wakeWaiters`, `installations.importRepos`.
- Produces: `async function claim(env: Env, actor: Actor, state: InstallStateRow, installationId: string): Promise<Response>` in `setup.ts`: the existing steps from `getInstallation` through `importRepos`, returning the same redirects as today. Both branches use it.
- Redirects: one candidate → `/setup?installed=<id>`; several → `/setup?choose=<encodeURIComponent(login)>,…` (sorted, logins as GitHub spells them); none → `/setup?error=none_to_connect`. Existing refusals unchanged (`expired`, `signin`, `not_admin`, `claimed`, `github`).
- Routing: `installation_id` present → the state must be `kind: 'install'`; absent → `kind: 'connect'`; else `expired`. The connect branch: take state, check expiry and signed-in person (as today), exchange the code (refused → `not_admin`), list the person's installations, keep those that `userAdministers(token, id)` and whose `teamOfInstallation(id)` is null, filtered by `state.accountLogin` (case-insensitive) when set; any GitHub failure → `github`.

- [ ] **Step 1: Write the failing tests** (fake GitHub; a connect URL is `http://x/github/setup?code=c&state=<state>`):
  - `it('connect claims the one unclaimed installation the person administers')`: `gh.userInstallations.set('tok', [{ id: '42', accountLogin: 'acme', accountType: 'Organization' }])`, `gh.admins.add('tok:42')` → `/setup?installed=42`; `installations.list` shows it with its repos.
  - `it('connect offers a choice when several qualify, then claims the named one')`: installs 42 (`acme`) and 43 (`beta`), both administered → `/setup?choose=acme,beta`; nothing claimed. A second connect with `accountLogin: 'BETA'` → `/setup?installed=43`.
  - `it('connect skips installations not administered or claimed by any team')`: 42 not administered, 43 claimed by another team, 44 claimed by this team → `/setup?error=none_to_connect`.
  - `it('connect and install states do not cross')`: a connect state with `installation_id=42` → `/setup?error=expired`; an install state without `installation_id` → `/setup?error=expired`; nothing claimed.
  - `it('connect: wrong person, refused code and GitHub failure')`: another signed-in user → `signin`; `exchangeUserCode` throws `badRequest` → `not_admin`; `listUserInstallations` throws `unavailable` → `github`; no installation rows.
- [ ] **Step 2: Run them to see them fail:** `npx vitest run src/installations.test.ts -t connect`. Expected: FAIL (redirects to `expired`).
- [ ] **Step 3: Extract `claim(...)`, then add the connect branch.**
- [ ] **Step 4: Run all Factory tests:** `npm test -w @nrvo/factory`. Expected: all PASS, including the existing claim tests unchanged.
- [ ] **Step 5: Commit** `factory: /github/setup connects an existing installation`.

### Task 4: Setup screen and docs

**Files:**

- Modify: `workers/factory/web/src/screens/Setup.tsx`
- Modify: `workers/factory/README.md` (the App setup notes and "Install the App and claim it")
- Modify: `workers/factory/ARCHITECTURE.md` (the claim paragraph, lines ~43-47)

**Interfaces:**

- Consumes: `installations.connect` (Task 1); the `?choose=` and `error=none_to_connect` redirects (Task 3).

- [ ] **Step 1: Setup.** Under "Install the GitHub App" (managers only), a secondary button **Connect an existing installation** calls `rpc('installations.connect', { teamId })` and `location.assign(connectUrl)`. With `?choose=` in the URL, an Alert titled "Choose the account to connect" lists one button per login, "Connect <login>", each calling the op with `accountLogin`. Add `none_to_connect: 'No installation you administer is waiting to be connected. Install the GitHub App first.'` to `INSTALL_ERRORS`. Replace the reinstall hint with: "Already installed on that account? Choose Connect an existing installation."
- [ ] **Step 2: Docs.** README: the "Only a new installation comes back here…" sentence becomes the Connect path (same wording as the Setup hint); in "Install the App and claim it", add a step for Connect. ARCHITECTURE: the claim paragraph names both ways in (install, connect) and that connect lists only installations the person administers.
- [ ] **Step 3: Check:** `npm run typecheck -w @nrvo/factory`, `npx biome check workers/factory`, `npm test -w @nrvo/factory`. Expected: no errors, all PASS.
- [ ] **Step 4: Commit** `factory: Setup connects an existing installation; docs`.

### Task 5: Real-App check on the local deploy

- [ ] **Step 1:** Rebuild and redeploy as in `workers/factory/README.md` ("Deploy to open-compute"), with `~/.config/nrvo-factory/app.env` loaded and the same secrets file.
- [ ] **Step 2:** As `you@example.com`, create a second team and choose Connect there: expected `/setup?error=none_to_connect` (the one installation on `nrvo-ai` belongs to the personal team). Then uninstall the App on GitHub and install it again from GitHub's App page (not from Factory), so the new installation is unclaimed; Connect from the personal team: expected `/setup?installed=<new id>` with `nrvo-ai/smoke-factory-2` listed.
- [ ] **Step 3:** Push the branch and open a draft PR against `nrvo-on-open-compute`.
