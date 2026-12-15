# Plan 5: one skill source, generated plugins, and agent-factory moved in — design

Date: 2026-12-15. Parent: [Nrvo on open-compute](2026-12-14-nrvo-on-open-compute-design.md)
("Skills", build order item 7). Approved by the owner in conversation, with one change to the
parent's order: agent-factory's plugin moves into this repo in Plan 5, not Plan 6.

## Intent and why

Every skill, agent, hook script and reference has one source, `packages/skills`; the plugins in
`plugins/` and `.claude-plugin/marketplace.json` are generated from it. Why now: the owner wants
`nrvo-ai/agent-factory` merged into this repo, and its plugin carries near-copies of `nrvo-dev`
files that have already drifted (`check-follow-ups.mjs`). With one source, a file two plugins use
is written once. Plan 6 then replaces agent-factory's scripts with `@nrvo/factory-runner`.

## Goals

- `packages/skills` (`@nrvo/skills`) holds one folder per plugin and a `shared/` folder; a
  dependency-free Node builder writes `plugins/<name>/` and the marketplace file from them.
- agent-factory's plugin lives in this repo (source `packages/skills/factory/`, output
  `plugins/agent-factory/`) and is in the `nrvo` marketplace. Its tests run in this repo's CI.
- Files more than one plugin uses live once, in `shared/`: `check-follow-ups.mjs` and the
  `lib/repo-file.mjs` and `lib/settings.mjs` it needs.
- CI rebuilds and fails when `plugins/` or the marketplace file differ from the source; `nrvo-dev`'s
  edit guard blocks hand edits to generated files.

## Non-goals

- No change to what any skill or agent says or does, except the one shared hook (below). Skill and
  plugin install names stay the same.
- Merging agent-factory's `lead`, `code-reviewer` and `plan-reviewer` with `nrvo-dev`'s
  `feature-lead` and reviewers: Plan 6, when the runner owns the agent definitions.
- The runner, agent definitions and registry: Plan 6.
- Archiving `nrvo-ai/agent-factory`: the owner decides after this lands.

## Anti-goals

- Two diverging copies of a file in the source, or a hand edit to `plugins/` that survives CI.
- A generated plugin that differs from today's in anything but the stated changes (users would get
  behaviour nobody reviewed).

## Approaches

- **One folder per plugin plus `shared/`, copied by a builder — chosen.** Each source folder is
  today's plugin tree unchanged; a small config lists which shared files each plugin takes. Smallest
  change that removes duplication; the output is checkable byte for byte.
- Per-skill folders with frontmatter saying which plugins include them: more flexible, but every
  skill gains build metadata and nothing today needs a skill in two plugins.
- Keep hand-written plugins and only import agent-factory: gets it in the repo but leaves the copies
  to drift, against the parent design.

## Design

- **Layout:** `packages/skills/{dev,autologger,study,factory}/` are the full plugin trees (manifest,
  skills, agents, references, scripts, hooks, monitors, evals, tests), moved from
  `plugins/{nrvo-dev,autologger,study}` and agent-factory's `plugins/agent-factory`.
  `packages/skills/shared/` holds shared files at the path they take inside a plugin.
  `packages/skills/plugins.json` is the build config: the marketplace's top-level fields, then per
  plugin its name, source folder, marketplace description and the shared files it includes, and
  the pinned external plugins (git-subdir source, sha, version) as they are today.
- **Builder:** `packages/skills/builder/`. `npm run build -w @nrvo/skills` replaces each
  `plugins/<name>/` with its source folder plus its shared files plus a `GENERATED.md` naming the
  source, and writes `.claude-plugin/marketplace.json`. `npm run check -w @nrvo/skills` builds into
  a temporary directory and exits 1 listing every file that differs, is missing or is extra. A
  shared file that also exists in the plugin's own folder is a build error. Versions and
  descriptions come from each plugin's `plugin.json`, so the two can no longer differ. The builder
  imports only `node:*`.
- **Generated marker:** one `GENERATED.md` per plugin directory rather than a header in each file,
  because a header would break SKILL.md frontmatter and JSON and change shipped bytes (designer's
  call; the parent says "a header").
- **Evals stay inside each plugin's source folder** and are copied out, because
  `claude plugin eval <dir>` reads `<dir>/evals` (designer's call; the parent puts them in
  `packages/skills/evals/`).
- **The shared hook:** agent-factory's `check-follow-ups.mjs` (opt-in through the repo file
  `.claude/agent-factory.md`, `follow_ups: issues`; also matches the `gh-factory` wrapper) replaces
  `nrvo-dev`'s (opt-in by the `origin` remote). This repo gets `.claude/agent-factory.md` with
  `follow_ups: issues`, so behaviour here is unchanged; old `kwcantrell/autologger` clones lose the
  check. `nrvo-dev` gets a patch version bump.
- **agent-factory import:** copied from `nrvo-ai/agent-factory` main at a recorded sha (history
  stays in that repo). Its open PR #18 is merged there first, or ported after. Its design docs and
  plans go to `docs/superpowers/` under their own names; its `docs/smoke-test.md` goes to
  `docs/developers/agent-factory-smoke-test.md` (not into the plugin folder, which ships whole).
  Its README's install steps change to this repo's marketplace. Users switch with
  `claude plugin install agent-factory@nrvo`.
- **Tests and CI:** `npm test -w @nrvo/skills` runs the builder tests, `dev`'s script tests and
  `factory`'s tests. `.github/workflows/plugins.yml` also triggers on `packages/skills/**`, runs
  `npm run check -w @nrvo/skills`, validates every generated plugin, and points its hook cases at
  the generated `plugins/nrvo-dev` scripts.
- **Docs:** `plugins/CLAUDE.md` moves to `packages/skills/CLAUDE.md` (plugins/ keeps a one-line
  pointer); `docs/developers/plugins.md`, root `CLAUDE.md`, `ARCHITECTURE.md`,
  `workers/factory/README.md` and the parent spec's status say where skills are edited.

## Left to the builder

- The exact `plugins.json` field names, and how the builder test fixtures are laid out.
- Whether `check-refs.mjs` should also scan `packages/skills/` (it must keep passing).
