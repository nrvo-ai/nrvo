# apps/factory — working notes for agents

Factory is the third app on Nrvo (the kernel and modules in `packages/`): a board service for an
agent factory. Design: the spec "Factory: the board service and GitHub App" (2026-12-12, agent-coordination repository).

## Layout

```
server/   @nrvo/factory-server — API, worker, migrations (Node type stripping)
  src/kernel.ts    Register/Names augmentation, configureKernel, job kinds
  src/schema.ts    Factory's tables, Postgres schema `factory`
  src/contract.ts  op inputs/outputs (web-safe)
  src/ops/         Factory's ops; index.ts registers all
  drizzle/         Factory's own migration set (kernel + factory)
web/      @nrvo/factory-web — Vite + React on @nrvo/ui: the board and setup
  src/api.ts       typed rpc, query keys, hooks; no socket: live screens poll (LIVE, 5 s)
  src/shell.tsx    top bar, team switcher (the chosen team is remembered), useTeam
  src/screens/     Board, Setup
```

Ports: API 8791, web 5184. Env: `.env.factory`, variables prefixed `FACTORY_`. Never import
another app.

## Rules

- **Never import another app** (`apps/autologger`, `apps/study` or their packages). Biome enforces it.
- Every capability is an op (`noun.verb`), authorized inside `run` with `requireTeam` / `requireCard`
  from `scopes.ts`; missing access is `not_found`. Content writes call `ctx.record`.
- **Allowlists:** `FACTORY_GITHUB_ACCOUNTS` / `FACTORY_GITHUB_USERS` (`env.allow`, required in
  production, `*` = any). The webhook drops deliveries off them unstored (`acceptDelivery`); setup
  refuses claims on other accounts.
- **Two non-op routes only:** `POST /hooks/github` (verify, allowlist, dedupe, queue) and `GET /github/setup`
  (complete the install claim). No business logic in either. Anything else is an op.
- **Human-only ops** have `surfaces: ['web']`, never `'mcp'`: `cards.create`, `installations.*`, `repos.list`, `leads.remove` and every `teams.*` op that changes
  membership. Owners and admins (scope level `manage`) claim and retire; members
  write.
- **Agents may never** create or close cards, retire leads,
  merge a PR or mark one ready. The service never runs an agent or calls an LLM.
- **Untrusted authors are dropped.** The worker keeps nothing from a GitHub author who is not an
  owner, member or collaborator (`untrustedAuthor` in `github/apply.ts`): no card or message, and
  the queued job's payload is cut to `{ event, deliveryId }`. There is no hold queue;
  the `held` columns and agent-side `cards.held` checks remain but are inert.
- **Protected repos only.** `github.token` refuses a repository whose default branch has no ruleset
  requiring approval of the most recent push that the App
  cannot bypass (`github/protection.ts`).
- **Agent keys:** every op that acts as an orchestrator or lead takes `{ orchestratorId | leadId, key }`
  (`agents.ts`); keys are stored hashed, returned once at register, compared in constant time, and
  only work for the person who registered them. A lead reaches only its own inbox and repo.
- Comment and issue text is stored and returned verbatim with its provenance and is never
  interpreted by the service; the MCP instructions tell agents to treat it as data.
- Installation tokens are GitHub's one-hour tokens scoped to one repo: never stored, never logged.
- Trigger word `@agent` (case-insensitive, whole word). Senders `OWNER`/`MEMBER`/`COLLABORATOR` are
  delivered, and so is a person GitHub reports otherwise who is a member of the installation's
  organization (private membership; `withPrivateMembers` in `github/apply.ts` asks GitHub). Everyone else is dropped. Lead labels are `lead:<feature>` with `^[a-z0-9][a-z0-9-]{0,40}$`.
- Schema changes: edit `server/src/schema.ts`, then `npm run db:generate -w @nrvo/factory-server`
  (a kernel schema change regenerates here too). Never edit generated migrations.
- Tests need Postgres: `TEST_DATABASE_URL=… npm test -w @nrvo/factory-server` (sibling `_factory`
  database). The dev seed (`server/src/seed.ts`) inserts rows directly and is idempotent.

Run and register the GitHub App: `docs/factory.md`. Design notes: `ARCHITECTURE.md`.
