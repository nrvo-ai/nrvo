---
name: stack
description: Starts, checks and tears down Nrvo dev stacks, either a worktree's own AutoLogger and Study on fixture data (up, down, status, prune, fixture), or the user's main stack (compose files, npm dev scripts, stt). Use when asked to run autologger or Study locally, get a dev environment or a stack for this worktree up, sign in with the dev login, work out why the dev servers are down, or find the fixture answers to check a result against. Not for running tests (the CLAUDE.md test commands), reading or diffing MCP tool descriptions (use the nrvo-dev:architecture-reviewer agent) or the first codebase tour (use nrvo-dev:start-here).
argument-hint: "[up|down|status|prune|fixture] [--apps …] | main [start|status|seed]"
---

# Stack

Two kinds of stack. A **worktree stack** is private to one git worktree: its own Docker Compose
project `nrvo-wt-<name>-<hash>` (a Postgres and an S3 container), ports and processes, loaded with fixture
data. The **main stack** is the user's own, on the fixed ports. Use a worktree stack whenever you
are in a worktree (any `agent-*` folder or other worktree); use the main stack only when the user
says "main" or asks about their own servers. Never touch the user's containers
(`autologger-postgres-1`, `study-postgres-1`, their S3), databases `autologger` and `study`, their
buckets, or ports 5173, 18081, 5183 and 8790 from a worktree stack.

## Worktree stack

Run from inside the worktree. Always this form (`<cmd>` and flags below):

```sh
node "${CLAUDE_PLUGIN_ROOT}/scripts/stack.mjs" <cmd> --data-dir "${CLAUDE_PLUGIN_DATA}" [--json]
```

| Command   | Run it when                                                      | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `up`      | you need running servers (UI check, browser work, RPC/MCP calls) | Builds the fixture once (cached), starts the worktree's own compose project `nrvo-wt-<name>-<hash>` (Postgres and S3 on two ports of its block), restores the fixture dump into database `wt_<name>_<app>` and its objects into bucket `wt-<name>-<app>`, makes an empty test database `wt_<name>_test`, starts API, worker and Vite per app, waits for health. Run again, it repairs: restarts stopped containers and dead processes, recreates a missing database, bucket or test database, keeps existing data |
| `status`  | before `up`, or when something looks down                        | Lists every worktree stack (ports, apps, `project` and its containers' states, `urls` of live ones, alive or orphan) and whether the main stack answers                                                                                                                                                                                                                                                                                                                                                           |
| `down`    | you are done, or before deleting the worktree                    | Stops this worktree's processes, removes its compose project with its volumes (every database and bucket in it), frees its ports                                                                                                                                                                                                                                                                                                                                                                                  |
| `prune`   | stacks are left behind by deleted worktrees                      | Dry run by default; `--yes` removes the compose projects and port blocks of this repo's gone worktrees (projects labelled `nrvo.dev.repo=<this checkout>` whose worktree folder is gone) and leftover fixture builds; projects of other repos are only listed under `foreign`, with the command to remove them by hand                                                                                                                                                                                            |
| `fixture` | you only need the fixture built or refreshed, no servers         | Builds the fixture in a throwaway compose project and caches `dump.pgc`, `objects/` and the answers; `--rebuild` forces it                                                                                                                                                                                                                                                                                                                                                                                        |

Flags: `--apps autologger,study` (default both; pass only what you need, it is faster), `--json`
(read this, not the text), `--yes` (prune), `--rebuild` (fixture), `--data-dir` (required for `up`
and `fixture`).

Rules:

- Docker is required (the stack and the fixture build run in containers). If Docker is down, `up`
  and `fixture` exit 5 with "Docker is not running" before anything else: tell the user; never
  fall back to the user's containers.
- A worktree first stacked by nrvo-dev 4.0 keeps that version's `db`, `bucket` and `storage` under
  `legacy` in its settings, and `up` prints them: they are in the user's containers, never touched
  by this version (issue #618 removes them by hand).
- Run `up` inside the worktree, never in the main checkout (exit 4). Running it again on a live
  stack prints the same summary; on a broken one it repairs what is missing or stopped and keeps
  the data. `down` then `up` resets the stack to the fixture.
- Read the `--json` result: `urls.<app>.web` and `.api` (the worktree's ports, 20000-20999; six per
  block: four app ports, Postgres and S3), `project`, `containers.postgres` and `containers.s3`
  (`name`, `id`, `state`), `postgres` (`port`, `user`, `password`), `s3` (`endpoint`, `key`,
  `secret`), `databases.<app>`, `buckets.<app>`, `ports`, `pids`, `sign_in`, `logs`,
  `fixture.<app>` (`key`, `answers`, `repo_answers`), `test_db.name` and `test_database_url` (run
  the server and module tests with `TEST_DATABASE_URL=<it>`; always set when `up` succeeds). Use
  these URLs, never the main ports.
- The worktree's containers are its own: drop and recreate its databases, stop its containers or
  change their settings to test a feature; nothing reaches the user's stack or another worktree.
  Read a database with `docker exec <containers.postgres.name> psql -U nrvo -d <databases.<app>>`.
- Sign in with the dev login as `fixture-owner@example.com` (the web login form, or
  `POST <api>/auth/dev-login {"email":"fixture-owner@example.com"}`).
- Logs are in `<worktree>/.claude/nrvo-dev/logs/` (one file per process). Stack state is the
  `stack` key in `<worktree>/.claude/nrvo-dev.local.md` (gitignored). A failed health check tails
  the logs and the containers' logs to stderr.
- Embeddings are off in worktree stacks (search by meaning is unavailable); stt is shared at
  `http://localhost:8090`. Never load stt's accurate (Nemotron) model.
- Fixture data is small and fixed. Check results against the answers file named in
  `fixture.<app>.repo_answers` (`apps/<app>/server/scripts/fixture-answers.json`): counts, titles,
  transcript lines at known seconds. If your change makes a fact differ, the answers file and the
  fixture change together.
- `prune --yes` also runs `git worktree remove` on clean `agent-*` worktrees under
  `.claude/worktrees/` (no uncommitted or unpushed work, no live processes) whose settings file
  shows `status: done|blocked` or `stack: down` and was last written more than 10 minutes ago. A
  worktree without a settings file, or with another status, is never removed.
- Worktree AutoLogger processes run with `STT_RERUN_MAX=0`, so a show's `accurateRerun` never
  queues accurate re-runs on the shared stt.
- Do not stop `up`'s processes by hand: use `down`. Stop only what you started.

Exit codes: 0 ok, 2 usage, 3 not ours (a resource it will not touch; nothing changed), 4 wrong
place (`up` and `down` need a worktree), 5 the containers or a health check failed (read the
tailed logs, fix, `down`, then `up` again). Anything else is an error: read stderr and report it.

Report: URLs per app, sign-in, the compose project, and anything that failed with its log lines.

## Main stack

In the main checkout, or when the user means their own servers ("run it on my machine"), use the main stack. Read `main-stack.md` in this skill's folder when the user asks for their own AutoLogger or Study
stack (arguments `main start|status|seed`), or an stt service: compose files, npm scripts, ports,
the `uv` bootstrap for stt, Study's `.env.study`, seeding and reset.
