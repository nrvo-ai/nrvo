# /agent-factory:create-github-app Implementation Plan

> **For agentic workers:** implement task by task, TDD, one commit per task.

**Goal:** A person-run skill and script that create a Factory GitHub App through GitHub's manifest
flow, write its credentials safely, verify it, and optionally make a protected scratch repo. A lead
asks for one through its card.

**Spec:** `docs/superpowers/specs/2026-12-13-create-github-app-design.md`

**Where:** worktree `/home/ymh/github-agent-coordination/.worktrees/create-app`, branch
`feat/create-github-app` (off `feat/plugin`). The plugin root is `plugins/agent-factory/`.

## Global Constraints

- Node ES modules, no dependencies, tests with `node --test` in `plugins/agent-factory`.
- Never print or log a secret: the key, the webhook secret, the client secret or the `code`. Never
  put a secret on argv. The key file and env file are mode 0600, written atomically with
  `writeAtomic` from `scripts/lib/settings.mjs`.
- The server listens on 127.0.0.1 only and checks a random `state`.
- Commit messages: `Plugin: <imperative>` plus a body giving the why, then a blank line and
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Tests must remove every temp folder they create (see #3).

## Task 1: the manifest script

**Files:** create `scripts/create-github-app.mjs`, `scripts/lib/app-manifest.mjs` and
`test/create-github-app.test.mjs`.

**Produces:**

- `buildManifest({ name, webhookUrl, publicUrl }) → object`: the spec's permissions, events and URLs.
- `envLines(app, keyFile) → string`
- `mergeEnvFile(existingText, newLines) → string`: replaces `GITHUB_*` lines and keeps the others.
- `exchange(code, { exec }) → app`: runs `gh api -X POST /app-manifests/<code>/conversions`. The
  `code` must match `^[A-Za-z0-9_-]+$`.
- `runServer({ port, state, manifest, owner, onCode, timeoutMs })`
- The CLI from the spec, including `--code`, `--verify` and a 15-minute timeout.

**Tests:**

- the manifest matches the spec exactly
- the page posts to `/settings/apps/new?state=` (or the org form with `--owner`)
- the callback with a wrong state is refused and writes nothing
- a bad `code` is refused before `gh` runs
- the exchange, with a fake `gh` on PATH, writes the key and env at 0600, merges an existing env
  file, and prints only id, slug and html_url (assert stdout has no secret)
- `--code` works without the server
- the timeout writes nothing and exits 1

## Task 2: verify

**Produces:** `--verify --env-file <path>` signs an App JWT (reuse or share the plugin's
signing code if any; otherwise `crypto.createSign`), calls `GET /app`, and prints a pass/fail
table of permissions and events against the manifest. No secrets are printed.

**Tests:** a fake GitHub HTTP server answering `/app` checks that the JWT is RS256 with the right
`iss`, and that the comparison reports missing permissions.

## Task 3: skill, lead rule, docs

**Files:**

- create `skills/create-github-app/SKILL.md`
- modify `skills/lead/SKILL.md` (add the one rule from the spec)
- modify `README.md` (a "Set up a Factory GitHub App" section) and `docs/smoke-test.md` (Part 2
  setup uses the skill)
- add an eval in `evals/` following the existing layout: `create-github-app-should-start`

**Checks:** `node --test` passes, and `claude plugin validate plugins/agent-factory` passes (same
warnings as before).

## Task 4: draft PR

Push `feat/create-github-app` and open a **draft** PR into `feat/plugin` (not `main`):

- title `Plugin: /agent-factory:create-github-app`
- body: what it does, why stacked, Verification checklist with real output, and the attribution
  line "🤖 Generated with [Claude Code](https://claude.com/claude-code)"
