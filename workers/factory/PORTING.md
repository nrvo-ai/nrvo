# Porting Factory to Workers

Files still written for the Postgres platform (`@nrvo/kernel-pg`, `@nrvo/host-node`). Until
ported they stay as they were, outside the Worker entry, `tsconfig.json` (`exclude`) and
`vitest.config.ts` (`include`). The task that ports a file removes its line here and from those
lists.

| File                                                                                              | Ported in |
| ------------------------------------------------------------------------------------------------- | --------- |
| `src/seed.ts`, `src/seed.test.ts`; the web app served from the Worker's assets (`vite.config.ts`) | Task 10   |
| `Dockerfile`, `compose.yaml`, `docs/deploy.md`, `docs/factory.md` (the Node deployment)           | Task 10   |

Ported in Task 7: `github/api.ts` (`github(env)`), `github/fake.ts`, `github/repos.ts`
(`upsertRepos` in a team object, keyed by `github_id`) and `github/setup.ts` (the install claim:
account object, then team object).

Ported in Task 8: `ops/inbox.ts` (the long poll on the team object's `Bus`). `releaseCard` moved
to `src/held.ts`; `github/apply.ts` imports it from there.

Ported in Task 9: `github/{webhook,route,apply}.ts` and their tests, `flows/*` (GitHubEventFlow,
PrCheckFlow). The webhook stores the payload in the account object and starts a Workflow whose
instance id is the delivery id; the team object applies it with the internal op `github.event`,
run as the system (`runSystemOp`, recorded with no actor).

Notes for the ports:

- Account ops run in the account object; `requireTeam` there reads `team_members` (src/ops/account.ts).
  Team ops get the caller's role as `ctx.role` from the router (scopes.ts).
- Change and group ids in a team object are scoped ids naming it, so `changes.revert` is homed by
  its change id.
- `repos.id` is a scoped id; the GitHub repository id is `repos.github_id`.
- An op's `prepare` reads its object through `currentObject()` (objects/current.ts) and the
  account object through `accountObject(env)` (objects/stubs.ts), e.g. `installationsOf(teamId)`.
