# workers/factory — working notes for agents

Factory is the third app on Nrvo (the kernel and modules in `packages/`): a board service for an
agent factory. Design: the spec "Factory: the board service and GitHub App" (2026-12-12, agent-coordination repository).

## Layout

```
src/            the Worker (Cloudflare Workers + SQLite Durable Objects; config cloudflare.config.ts)
  index.ts        entry: the host's router; exports the objects and Workflows
  env.ts          the Worker env (bindings, settings, secrets) and the host config
  objects/        AccountObject (identity, personal teams, installations), TeamObject (a team's data);
                  stubs.ts (RPC stubs), current.ts (the object an op's `prepare` runs in)
  scopes.ts       team and card scopes on the caller's `ctx.role`; team ops' homes (teamRef, teamHomeOf)
  kernel.ts       Register/Names augmentation, op input schemas
  schema/         account.ts and team.ts: Factory's SQLite tables on each side
  contract.ts     op inputs/outputs (web-safe; exported as @nrvo/factory/contract)
  ops/            Factory's ops; index.ts registers them (dev.ts: dev.seed, dev servers only)
  github/         webhook (verify, check the lockdown lists, store, start a Workflow), route.ts
                  (event → actions), protection.ts (whether a repo is guarded; cached), apply.ts
                  (internal ops github.event / github.prCheck), setup.ts (install claim), api client
  flows/          Workflows: GitHubEventFlow (one per delivery), PrCheckFlow (a delayed PR check)
drizzle/        account/ and team/: one migration set per kind of object
index.html      the web app's page; vite.config.ts builds it and the Worker together (cf build)
web/            Vite + React on @nrvo/ui: the board, setup
  src/api.ts      typed rpc, query keys, hooks; no socket: live screens poll (LIVE, 5 s)
  src/shell.tsx   top bar, team switcher (the chosen team is remembered), useTeam
  src/screens/    Board, Setup
```

`npm run dev -w @nrvo/factory` (`cf dev`) serves the Worker and the web app on :5184. Settings are
text bindings read from the build's environment and secrets set at deploy (`cloudflare.config.ts`;
README.md lists them, with the open-compute deploy and its checks). Never import another app.

## Rules

- **Never import another app** (`apps/autologger`, `apps/study` or their packages). Biome enforces it.
- Every capability is an op (`noun.verb`), authorized inside `run` with `requireTeam` / `requireCard`
  from `scopes.ts`; missing access is `not_found`. Content writes call `ctx.record`.
- **Two non-op routes only:** `POST /hooks/github` (verify, drop what the lockdown lists
  `FACTORY_GITHUB_ACCOUNTS` / `FACTORY_GITHUB_USERS` don't allow, store, start the delivery's
  Workflow) and `GET /github/setup` (complete the install claim; refuses an account off the list).
  No business logic in either. Anything else is an op.
- **Human-only ops** have `surfaces: ['web']`, never `'mcp'`: `cards.create`,
  `installations.*` (`installations.list` returns each installation with its repos),
  `repos.protection`, `leads.remove`
  and the `teams.*` ops that change a team: `teams.save` (create or rename) and `teams.members`
  (add, invite, set roles, remove, revoke invites and leave, all or nothing; an email never changes
  a member, only their userId does). Owners and admins (scope level `manage`) claim and retire;
  members write.
- **Internal ops** (only Factory's own routes run them) have `surfaces: ['internal']`: no client
  surface reaches them and they are in no catalog. `installations.importRepos` is the team half of
  the install claim that `GET /github/setup` runs with `routeOp(..., 'internal')`. `github.event` and
  `github.prCheck` are run by the Workflows through `TeamObject.applyGitHubEvent` / `runPrCheck`
  as the system (`runSystemOp`: no caller, no role; changes recorded `via: 'system'`, no actor).
  `dev.seedBoard` is the team half of `dev.seed`, run after the account half commits.
- **Dev-only:** `dev.seed` (web, superadmin) exists only when `DEV_LOGIN=1` and not in production;
  otherwise it answers `not_found`.
- **Agents may never** create or close cards, retire leads, merge a PR or mark one ready. The
  service never runs an agent or calls an LLM.
- **Only trusted authors reach Factory:** `github.event` drops an authored delivery (an issue opened
  or edited, a comment, a review, a review comment) whose author is not trusted: no card, no
  message. There is no hold queue. `held` columns stay (migrations only add) and are always false;
  team migration 0003 closed what was held, and the agent-side held guards stay, fail-closed.
- **Lead tokens only for protected repos:** `github.token` checks `repoProtection`
  (`github/protection.ts`: a ruleset on the default branch requiring an approval of the last push
  that the App cannot bypass) before minting, and answers `forbidden` otherwise.
- **Agent keys:** every op that acts as an orchestrator or lead takes `{ orchestratorId | leadId, key }`
  (`agents.ts`); keys are stored hashed, returned once at register, compared in constant time, and
  only work for the person who registered them. A lead reaches only its own inbox and repo.
- Comment and issue text is stored and returned verbatim with its provenance and is never
  interpreted by the service; the MCP instructions tell agents to treat it as data.
- Installation tokens are GitHub's one-hour tokens scoped to one repo: never stored, never logged.
- Trigger word `@agent` (case-insensitive, whole word). Authors `OWNER`/`MEMBER`/`COLLABORATOR` are
  trusted, and so is a person GitHub reports otherwise who is a member of the installation's
  organization (private membership; `withPrivateMembers` in `github/apply.ts` asks GitHub). Lead labels are `lead:<feature>` with `^[a-z0-9][a-z0-9-]{0,40}$`.
- Schema changes: edit `src/schema/account.ts` or `src/schema/team.ts`, then `npm run db:generate
  -w @nrvo/factory` (both migration sets). Never edit generated migrations. The sets also
  create the host's identity tables and the kernel's change log (`drizzle.config.ts` includes
  their schema files), so a host or kernel schema change regenerates them too. Objects made
  before that (by the old DDL) are upgraded by `migrateWithBaseline` (`ACCOUNT_BASELINE`,
  `TEAM_BASELINE`; `src/objects/upgrade.test.ts`).
- Tests run in the Workers pool (`npm test -w @nrvo/factory`), on fresh objects per test.

Run, deploy and register the GitHub App: `README.md`. Design notes: `ARCHITECTURE.md`.
