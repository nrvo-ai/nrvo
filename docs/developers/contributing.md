---
title: Contributing
section: developers
order: 60
description: Run the dev stack, follow the house rules, test your change and open a pull request.
---

AutoLogger is open source in the [Nrvo](https://github.com/nrvo-ai/nrvo) monorepo: Nrvo is the
kernel and shared modules AutoLogger and the other apps are built on. Read the repository's
[ARCHITECTURE.md](https://github.com/nrvo-ai/nrvo/blob/main/ARCHITECTURE.md) (the platform),
[CLAUDE.md](https://github.com/nrvo-ai/nrvo/blob/main/CLAUDE.md) (the rules that keep the codebase
consistent) and [Architecture](/docs/developers/architecture) (AutoLogger) first.

## Run it locally

You need Node 22 or newer and Docker.

```bash
git clone https://github.com/nrvo-ai/nrvo.git && cd nrvo
docker compose -f compose.dev.yaml up -d   # Postgres :54329, S3 (SeaweedFS) :9000
cp .env.example .env                       # DEV_LOGIN=1 lets you sign in with any email
npm install
npm run db:migrate
npm run dev:server                         # API on :18081 (migrates on boot)
npm run dev:web                            # SPA on :5173, proxies /api and /ws
npm run dev:worker -w @autologger/server   # transcription + YouTube jobs
```

The worker needs `yt-dlp` on the host for YouTube import. To skip installing it, run the worker in
Docker instead: `docker compose -f compose.dev.yaml --profile worker up -d --build`.

Open `http://localhost:5173` and sign in. The first account becomes the instance admin.
Transcription needs `DEEPGRAM_API_KEY` in `.env`, or `STT_URL`/`STT_TOKEN` for the self-hosted stt
service (`docker compose -f compose.dev.yaml --profile stt up -d`); without either, uploads still
work and are not transcribed. More on storage and the worker in [Self-hosting](/docs/developers/self-hosting).

## House rules

- **One op per capability.** New behaviour is a new op (`defineOp`) in the app or module that owns
  it, with its input schema and output type in that contract (AutoLogger:
  `apps/autologger/server/src/ops/<domain>.ts` and `apps/autologger/contract/src/ops.ts`). The web
  app, MCP and Companion all call ops; don't add bespoke REST routes.
- **Authorize inside the op** with the app's scope helpers (AutoLogger: `requireShow`,
  `requireSession` or `requireTeamRole`). Missing access answers `not_found`.
- **The kernel knows no app nouns** and the packages never import an app; apps never import each
  other. Code two apps need moves into a package.
- **Record content writes** with `ctx.record` (before and after) so they can be undone, and
  **publish** realtime messages with `ctx.publish`.
- **Op descriptions are agent documentation.** Write them for an LLM reading the MCP tool list:
  units, where ids come from, side effects.
- **Apps never call an LLM.** AI features are MCP tools used by external agents.
- The server runs on Node's type stripping: erasable TypeScript only (no enums, namespaces or
  parameter properties), and relative imports end in `.ts`.
- Schema changes: edit the owning `schema.ts` (the app's: `apps/autologger/server/src/db/schema.ts`;
  the kernel's or a module's: `packages/<name>/src/schema.ts`), then run `npx drizzle-kit generate`
  in `apps/autologger/server`, and also in `apps/study/server` for kernel and module tables.
  Factory's own tables (`workers/factory/src/schema/account.ts`, `team.ts`): `npm run db:generate
  -w @nrvo/factory`, two sets each object applies on start; it takes no `kernel-pg` tables (see
  [recipes/schema-change.md](recipes/schema-change.md)). Never edit generated migrations.
- UI keeps the established look: see `apps/autologger/web/DESIGN.md` and the shared design system in
  `packages/ui` (its `CLAUDE.md`). The primitives are shadcn/ui components on Base UI (style
  `base-nova`, Tailwind v4); `packages/ui/components.json` describes that setup, so the shadcn
  CLI and its MCP server add new primitives under `packages/ui/src/primitives` (then make their
  imports relative and export them from `src/index.ts`). Restyle anything you add to the tokens
  in `DESIGN.md` before using it.

## Tests and checks

```bash
docker exec <postgres> createdb -U autologger autologger_test   # once
npm test            # all workspaces
npm run typecheck
npm run lint        # Biome, as CI runs it; npx biome check --write . fixes formatting
```

Ops tests run against a real Postgres (`TEST_DATABASE_URL`, default `autologger_test` on :54329).
Keep them lean: the happy path, a permission failure, and undo for content writes. For UI changes,
also run `npx vite build` in `apps/autologger/web` and check the page in a browser, at phone width too.

### Pre-push hook

`npm install` points git at [`.githooks/`](https://github.com/nrvo-ai/nrvo/tree/main/.githooks)
(`core.hooksPath`), so every push first runs
[`.githooks/pre-push`](https://github.com/nrvo-ai/nrvo/blob/main/.githooks/pre-push): it
exports each pushed commit to a temporary folder and runs `biome check .` there, the same check
as CI's lint, so uncommitted, untracked and ignored files don't count. It blocks the push when
Biome reports an error. It lets the push through, printing `lint not checked`, when Biome is not
installed or is not the version `package-lock.json` pins (`run npm ci`), or a commit can't be
exported; it skips delete-only pushes. Bypass it with `git push --no-verify` or
`NRVO_SKIP_LINT=1`.

- It runs only while the checked-out branch has `.githooks/`. CI lints the pull request merged
  into the current `main`, so a `main` that moved on can still fail CI: rebase on `origin/main`.
- The setting covers every worktree of the clone and replaces any hooks in `.git/hooks`. An
  existing clone needs one `npm install` to turn it on. `npm install` leaves a `core.hooksPath`
  you already set alone, in any scope (husky, or a global hooks folder in `~/.gitconfig`), and
  prints `pre-push lint not installed`; run `git -c core.hooksPath=.githooks push` to use the hook
  anyway, or chain `.githooks/pre-push` from your own hooks. Undo it with
  `git config --unset core.hooksPath` (the next `npm install` sets it again).

A live Deepgram check (a paid call of well under a cent) is skipped unless you opt in:

```bash
DEEPGRAM_TEST_API_KEY=<key> npm run test:deepgram -w @autologger/server
```

## Pull requests

1. Keep one concern per change, on a branch from an up-to-date `main`
   (`git switch -c <feat|fix|docs|chore|refactor>/<short-name>`).
2. Commit messages follow the history: `<Area>: <imperative summary>`, then a blank line and the
   why. Areas: `Core`, `Host`, `Web`, `Design`, `Media`, `MCP`, `Companion`, `Study`, `Factory`, `stt`, `Plugins`,
   `Lint`, `Dev`, `Deploy`, `Docs`.
3. Open a pull request against `main`. CI runs lint, typecheck, the tests against Postgres and the
   web and Companion builds.
4. Anything you leave out or find outside your scope becomes its own GitHub issue; the pull
   request's follow-ups link those issues.

## With Claude Code

The `nrvo-dev` plugin, in this repo's own marketplace, walks you through all of this:

```bash
claude plugin marketplace add nrvo-ai/nrvo
claude plugin marketplace add pbakaus/impeccable         # optional: design plugin nrvo-dev's UI agents use
claude plugin install nrvo-dev@nrvo                      # four skills (start-here, task, stack, file-issue), review/QA/design agents, guard hooks; guidance for each code area lives in the CLAUDE.md files and recipes next to the code
```

Then run `/nrvo-dev:start-here` for a guided first tour and a starter issue. The plugins
themselves live in [`plugins/`](https://github.com/nrvo-ai/nrvo/tree/main/plugins); see
[Claude Code plugins](/docs/developers/plugins) to change them.

## Editing these docs

These pages are Markdown files built into AutoLogger's web app: AutoLogger's own in
`apps/autologger/docs/`, and the repository-wide developer pages (this one and
[Claude Code plugins](/docs/developers/plugins)) in the root `docs/`. A page is
`<folder>/<section>/<slug>.md` (sections `guide`, `agents`, `developers`) and is published at
`/docs/<section>/<slug>` once it starts with front matter; two files may not publish the same
path:

```yaml
---
title: Logging a session
section: guide
order: 20
description: One sentence for the sidebar, the home page and search results.
---
```

The sidebar follows section, then `order`, then title; there is no separate navigation file. Link
to other pages with app paths such as `/docs/guide/topics` and to headings with `#heading-slug`.
Plain Markdown, GFM tables and fenced code; no raw HTML. A file without front matter is not
published. Every page has an "Edit this page on GitHub" link at the bottom.
