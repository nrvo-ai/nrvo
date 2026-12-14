# Porting Factory to Workers

Files still written for the Postgres platform (`@nrvo/kernel-pg`, `@nrvo/host-node`). Until
ported they stay as they were, outside the Worker entry, `tsconfig.json` (`exclude`) and
`vitest.config.ts` (`include`). The task that ports a file removes its line here and from those
lists.

| File                                                                                                                                     | Ported in |
| ---------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `src/ops/cards.ts`, `src/ops/installations.ts`, `src/ops/leads.ts`, `src/ops/orchestrators.ts`                                           | Task 7    |
| `src/ops/changes.ts` (`changes.list`, `changes.revert`, split from `ops/account.ts`)                                                     | Task 7    |
| `src/agents.ts`, `src/scopes.ts`                                                                                                         | Task 7    |
| `src/board.test.ts`, `src/installations.test.ts`, `src/leads.test.ts`, `src/agents.test.ts`, `src/revert.test.ts`, `src/factory.test.ts` | Task 7    |
| `src/ops/inbox.ts`, `src/inbox.test.ts`                                                                                                  | Task 8    |
| `src/github/*` (with its tests and fixtures); `src/flows/*` are placeholders                                                             | Task 9    |
| `src/seed.ts`, `src/seed.test.ts`; the web app served from the Worker's assets (`vite.config.ts`)                                        | Task 10   |
| `Dockerfile`, `compose.yaml`, `docs/deploy.md`, `docs/factory.md` (the Node deployment)                                                  | Task 10   |

Notes for the ports:

- Account ops run in the account object; `requireTeam` there reads `team_members` (src/ops/account.ts).
  Team ops get the caller's role as `ctx.role` from the router.
- `changes.revert` takes only a change id, but team changes live in each team object's change
  log: the op needs a home (e.g. a `teamId` input, or scoped change ids).
- `repos.id` is a scoped id; the GitHub repository id is `repos.github_id`.
