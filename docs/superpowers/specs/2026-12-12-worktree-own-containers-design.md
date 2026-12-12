# Worktree stacks get their own Postgres and S3 containers

Status: approved approach (option 1); builder check done; legacy cleanup by hand (user's call). Owner: nrvo-dev plugin (`plugins/nrvo-dev`).

## Why

Feature leads (`nrvo-dev:feature-lead`) build each feature in a git worktree with its own dev
stack (`plugins/nrvo-dev/scripts/stack.mjs`). Today that stack's data lives *inside the user's own
dev containers*: the worktree database `wt_<name>` and the fixture templates `nrvo_fixture_<key>`
in `autologger-postgres-1` / `study-postgres-1`, buckets `wt-<name>` in the user's SeaweedFS, and
the test databases `wt_<name>_test(_study)` always in AutoLogger's Postgres.

On 2026-12-12 two of three parallel leads opened PRs whose database suites never ran: the user's
`autologger-postgres-1` was stopped, `createTestDb` returned null, and the lead instructions say
"null → skip the DB tests, list them under Needs your call". Beyond availability, sharing the user's
servers means a worktree can't safely test anything server-wide (drop/recreate databases, roles,
extensions, settings, wiping storage, outages), and only name guards (`assertOurs`) stand between
an agent bug and the user's data.

The user's goal, in their words: worktrees use their own containers "so they are able to fully
test everything, for example add/delete data, or anything else needed to fully test their feature
without having to worry about modifying anything on my or other worktrees' data."

## Goals

- Each worktree stack runs its **own Postgres container and own S3 (SeaweedFS) container**,
  started by `stack up` and removed, data included, by `stack down` / `prune`.
- The worktree's app databases, fixture data, buckets and test databases all live there.
  `test_database_url` is always set when `stack up` succeeds.
- The worktree can do anything to its containers (drop everything, stop them, change settings)
  without any effect on the user's stack or another worktree.
- No stack operation ever touches the user's containers (`autologger-postgres-1`,
  `study-postgres-1`, their S3) — not for fixtures, templates, test databases or cleanup.
- If the containers cannot start (Docker down, image missing and unbuildable, port clash), `stack
  up` fails loudly and the lead reports `blocked: stack`; it never silently skips tests.

## Non-goals

- The stt service and the embedding endpoint stay shared by URL (services, not data; `EMBED_URL`
  stays empty, `STT_RERUN_MAX=0` as today).
- No change to the apps, their test setups or CI (`TEST_DATABASE_URL` keeps working as is).
- The user's main stack and `compose.study.yaml` / `apps/autologger/compose.yaml` are unchanged.
- Memory tuning: if parallel leads hit memory limits, revisit a shared plugin-owned S3 (option 2)
  or shared plugin-owned servers (option 3).

## Anti-goals (a failure even if it works)

- Any code path that can still create, drop or write in a user container.
- A lead PR whose database suites did not run without saying `blocked` loudly.
- Leftover containers or volumes after `down` / `prune` piling up across runs.

## Approaches considered

1. **Per-worktree Postgres + S3 (chosen).** Full isolation, including server-wide and outage
   testing. Cost: ~5–10 s at `up`, a few hundred MB of RAM per worktree (≈1 GB for 3 leads).
2. Per-worktree Postgres, one plugin-owned S3 shared by worktrees (bucket each). Lighter; no S3
   wipe/outage testing; bucket-name slips can hit a sibling worktree.
3. One plugin-owned Postgres + S3 shared by all worktrees. Cheapest; worktrees can still
   interfere; nothing server-wide is testable.

The user picked 1, "revisit 2 or 3 if we start running into memory issues".

## Design

### Containers

- One **Compose project per worktree**, name `nrvo-wt-<clean name>` (derived from
  `resourceNames`; guarded by `assertOurs('project', …)`), from a compose file shipped in the plugin
  (e.g. `plugins/nrvo-dev/scripts/stack.compose.yaml`), run with `docker compose -p <project> -f
  <file> up -d --wait`.
- Services: `postgres` (image `nrvo-postgres:17-pgvector`, the same image the apps use, built from
  `deploy/postgres` of the main checkout when missing) and `s3` (`chrislusf/seaweedfs`, same
  invocation as `compose.study.yaml`, one identity with Admin/Read/Write/List/Tagging).
- Both bound to `127.0.0.1` only, on two new ports of the worktree's existing port block
  (`portsOf` in `lib/resources.mjs` has 10 slots, 4 used: add e.g. `pg` = base+4, `s3` = base+5).
- Data on **tmpfs / anonymous volumes** removed with `down -v`: nothing survives `stack down`.
- Every container carries labels `nrvo.dev.worktree=<name>` and `nrvo.dev.path=<worktree path>`
  so `prune` and `status` find them, and `assertOurs` can verify ownership before removal.
- Credentials: fixed dev values per stack (e.g. user `nrvo`, password `nrvo`, S3 key/secret
  `nrvo`/`nrvo-secret`), fine because they bind to localhost only and die with the stack. They are
  never read from the user's `.env` files.
- One Postgres server holds both apps' databases (e.g. `autologger`, `study` or the existing
  `wt_<name>` name) and the test databases; one S3 holds both apps' buckets. Per-app containers
  are not needed: the isolation boundary is the worktree.

### `stack up`

1. Allocate the port block (as today, now with pg and s3 ports).
2. Start the compose project and wait for health (`pg_isready`; S3 answering). Failure → exit 5
   with the container logs tailed; nothing half-started is left running (compose down).
3. For each app: ensure the fixture (below), `pg_restore` its `dump.pgc` into a fresh database in
   the worktree's Postgres, create the app's bucket and upload `objects/`.
4. Create the test databases `<…>_test` and `<…>_test_study` in the worktree's Postgres;
   `test_database_url` points there (always non-null on success).
5. Start API, worker and Vite per app with `DATABASE_URL` / `STUDY_DATABASE_URL` and `S3_*`
   pointing at the worktree's containers; health checks as today.
6. Record the project name, container ids and ports in the worktree settings, before creating
   anything (so `down` can always clean up), as `up` already does for databases.

### Fixtures

- The fixture cache on disk stays as is (`<dataDir>/fixture/<app>/<key>/` with `dump.pgc`,
  `objects/`, `answers.json`, `meta.json`, same `fixtureKey`).
- **The build** no longer uses the user's containers: it starts a throwaway compose project
  (`nrvo-fixture-build-<app>`, same compose file, own ports), seeds there via the fixture CLI,
  dumps, copies objects, then removes the project.
- **Template databases `nrvo_fixture_<key>` go away**: the dump is small (Study ≈ 132 KB), so
  `pg_restore` per `up` is fast. No restore-under-temp-name dance needed.

### `stack down`, `status`, `prune`

- `down`: kill the processes (as today, with `assertGroupOurs`), then `docker compose -p <project>
  down -v --remove-orphans` after checking the project's labels name this worktree. Free the
  port block.
- `status`: report the containers' state alongside the processes.
- `prune`: also removes compose projects / containers labelled `nrvo.dev.worktree` whose worktree
  no longer exists (or is removable by today's rules), and leftover `nrvo-fixture-build-*`
  projects.
- **No legacy path.** The new code has no code path into the user's containers at all, not even
  for cleanup. Old-style leftovers are removed once by hand (below).
- **Re-running `up` on an existing stack repairs, never resets:** it checks the containers'
  health as well as the processes, restarts stopped containers, recreates a missing database,
  bucket or test database (restoring the fixture only into a database that is missing), restarts
  dead processes, and keeps data the lead changed on purpose. To get pristine fixture data back, a
  lead runs `stack down` then `stack up`. (Orchestrator's call.)

### One-time cleanup of the user's containers (by hand, not in the code)

Decided by the user: once the PR is merged and no old-style stack is running (`stack status` in
each worktree; worktree settings with `db` but no compose project), the orchestrator lists the
leftovers in the user's containers — databases `nrvo_fixture_*`, `wt_*` in `autologger-postgres-1`
and `study-postgres-1`, buckets `wt-*` / `nrvo-fixture-*` in their S3 — shows the list to the user
and drops them with the user's OK. On 2026-12-12 `study-postgres-1` held
`nrvo_fixture_9ee2d34067d00466` and `nrvo_fixture_2f305763f8b3ba63`; `autologger-postgres-1` was
stopped and not inspected. Stacks of the old version that are still up when the new code lands are
taken down with the old plugin version first.

### qa agent

`plugins/nrvo-dev/agents/qa.md`, `plugins/nrvo-dev/references/qa-sandbox.md` and
`plugins/nrvo-dev/SECURITY.md` today `docker exec` into the user's containers to read `wt_*`: they
move to the worktree's own containers (the container id or pg port from the `stack up` summary).

### Lead and skill instructions

- `plugins/nrvo-dev/agents/feature-lead.md`: the DB suites always run with
  `TEST_DATABASE_URL=<test_database_url>`; a failed `stack up` is `blocked: stack` (with the
  reason), never "skip and list under Needs your call". Leads may freely drop/recreate, stop or
  reconfigure their own containers to test a feature; re-running `stack up` repairs them, and
  `stack down` + `stack up` resets to the fixture.
- `plugins/nrvo-dev/skills/stack/SKILL.md`: new summary fields (containers, pg/s3 ports), the
  "null when AutoLogger's Postgres is down" text removed, Docker as a hard requirement.
- `stack.mjs` header comment, `docs/developers/` page on worktree stacks if one describes them,
  and the plugin version (minor bump, behaviour change) with its catalogue entry.

## Tests

- `stack.test.mjs` / `resources.test.mjs` (stubbed `run`): compose invocation with the right
  project name, labels and ports; `up` records the project before starting; `down` refuses a
  project whose labels name another worktree; `test_database_url` points at the worktree's pg
  port; no `docker exec` against `autologger-postgres-1` / `study-postgres-1` anywhere (assert on
  every recorded command); no command names a user container; re-running `up` with a stopped container restarts it and keeps an existing database.
- `stack.it.test.mjs` / `fixture.it.test.mjs` (real Docker, `NRVO_STACK_IT`): `up` on a stopped
  user stack works (the user's containers can be absent); two worktrees up at once do not see each
  other's data; `down` leaves no container or volume with that project's label.

## Left to the builder

- Exact compose file layout, health-check commands, label names, port slots, database and bucket
  names inside the worktree containers, and how `deploy/postgres` is built when the image is
  missing.
- Whether `status` shows memory use.
- Database and bucket names inside the worktree containers, fixture-build ports, rebuilding cached
  fixtures that were built without storage.
