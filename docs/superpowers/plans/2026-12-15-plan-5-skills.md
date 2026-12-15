# Plan 5: one skill source and generated plugins (agent-factory moved in) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move every plugin's source into `packages/skills` (`@nrvo/skills`), generate `plugins/` and
the marketplace file from it with a dependency-free builder, and bring `nrvo-ai/agent-factory`'s
plugin in as one of the generated plugins.

**Architecture:** Each plugin's whole tree lives in `packages/skills/<folder>/`; files more than one
plugin uses live once in `packages/skills/shared/` at the path they take inside a plugin;
`packages/skills/plugins.json` says which plugin takes which shared files and holds the
marketplace's fixed fields and pinned external plugins. `builder/build.mjs` computes the output as a
file map; `builder/cli.mjs build` writes it, `check` diffs it against the committed tree for CI.

**Tech Stack:** Node ≥ 24 ESM `.mjs`, `node:test`, no npm dependencies; Biome; GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-15-plan-5-skills-design.md` (parent:
`docs/superpowers/specs/2026-12-14-nrvo-on-open-compute-design.md`, "Skills").

## Global Constraints

- The builder imports only `node:*` modules ("`@nrvo/skills`' builder imports nothing of Nrvo's").
- Generated output for `autologger`, `study` and `nrvo-dev` is byte-identical to today's except the
  added `GENERATED.md` and the shared follow-ups hook (Task 4). Install names stay `autologger`,
  `study`, `nrvo-dev`, `agent-factory`; the marketplace stays `nrvo`.
- One `GENERATED.md` per generated plugin directory; no per-file headers.
- Evals stay inside each plugin's source folder and are copied out.
- A shared file that also exists in a plugin's own source folder is a build error.
- Versions and descriptions in the marketplace come from each plugin's `.claude-plugin/plugin.json`.
- agent-factory is copied from `nrvo-ai/agent-factory` `main` at a recorded sha; its history stays
  there. Archiving that repo is out of scope.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A stale file left in `plugins/<name>/` after a source file is deleted or renamed: `build` must
   remove it and `check` must report it as extra (Task 1 test `removes files the source no longer has`).
2. Output that is not deterministic (directory read order, JSON key order, trailing newline) makes
   CI flap: two builds give identical bytes (Task 1 test `is deterministic`).
3. Executable bits: `gh-factory` and `git-credential-factory` are run directly by git and gh; the
   copy must keep mode `0755` (Task 1 test `keeps the executable bit`, Task 3 check).
4. The shared `lib/repo-file.mjs` resolves `./settings.mjs` against each plugin's own
   `settings.mjs`; both must export `readSettings(file) -> {data, body} | null` (Task 4 test in the
   dev plugin).
5. A hand edit under `plugins/` by an agent: the guard blocks it with a reason naming the source
   path; `plugins/CLAUDE.md` (hand-written pointer) stays editable (Task 5 tests).

---

### Task 1: The builder

**Files:**

- Create: `packages/skills/package.json`, `packages/skills/builder/build.mjs`,
  `packages/skills/builder/cli.mjs`
- Test: `packages/skills/builder/build.test.mjs` (fixtures built in a temp dir by the test)

**Interfaces:**

- Produces:
  - `plugins.json` shape: `{ marketplace: { name, description, owner }, plugins: [{ name, source,
    shared?: string[] }], external: [ <marketplace entry, verbatim> ] }`. `source` is a folder under
    `packages/skills/`; `shared` lists paths under `packages/skills/shared/`.
  - `buildFiles(skillsDir: string): Map<string, { data: Buffer, mode: number }>`, keys repo-relative
    POSIX paths (`plugins/<name>/…`, `.claude-plugin/marketplace.json`). Throws `Error` naming the
    path on a shared/own clash, a missing shared file or a plugin whose `plugin.json` `name` differs
    from its config name.
  - `writeFiles(repoRoot: string, files: Map, pluginNames: string[]): void` — replaces each
    `plugins/<name>/` wholly, writes the marketplace file, leaves everything else under `plugins/`.
  - `diffFiles(repoRoot: string, files: Map, pluginNames: string[]): { changed: string[], missing:
    string[], extra: string[] }`, each sorted.
  - CLI: `node builder/cli.mjs build|check` (repo root = two levels up from `packages/skills`);
    `check` prints one `changed|missing|extra <path>` line each and exits 1 when any. Scripts:
    `"build": "node builder/cli.mjs build"`, `"check": "node builder/cli.mjs check"`,
    `"test": "node --test builder/"` (Task 2 extends `test`).
  - Plugin tests run against the generated copies in `plugins/`, where shared files sit next to
    the plugin's own (a source folder alone is incomplete once it takes shared files).
- Marketplace entry per plugin: `{ name, source: "./plugins/<name>", description, version }` from
  its `plugin.json`, plus `dependencies` when `plugin.json` has them; plugins in config order, then
  `external` in order. JSON written with 2-space indent and a trailing newline.
- `GENERATED.md` text: `Generated by @nrvo/skills from packages/skills/<source>/ (and
  packages/skills/shared/). Do not edit: change the source and run npm run build -w @nrvo/skills.\n`

- [ ] **Step 1: Write the failing tests** in `build.test.mjs`, each building a fixture skills dir
      (two plugins `a` and `b`, a shared `scripts/x.mjs` taken by both) and a fake repo root:
  - `copies each plugin with its shared files and a GENERATED.md` — output has
    `plugins/a/skills/s/SKILL.md`, `plugins/a/scripts/x.mjs`, `plugins/b/scripts/x.mjs`, and
    `plugins/a/GENERATED.md` containing `packages/skills/a/`.
  - `writes the marketplace from plugin.json` — entry `{name:'a', source:'./plugins/a', description,
    version:'1.2.3'}` equal to `plugin.json`'s; `external` entries follow verbatim.
  - `refuses a shared file the plugin also has` — throws with message containing `scripts/x.mjs`.
  - `refuses a plugin.json name that differs from the config` — throws.
  - `keeps the executable bit` — a `0o755` source file has `mode & 0o111` set in the output and on
    disk after `writeFiles`.
  - `removes files the source no longer has` — after `writeFiles`, an extra
    `plugins/a/old.md` is gone; `plugins/CLAUDE.md` and `plugins/other/x` (not a configured plugin)
    are kept.
  - `check reports changed, missing and extra` — `diffFiles` after editing one output file, deleting
    one and adding one returns each path in the right list; after a fresh `writeFiles` all empty.
  - `is deterministic` — two `buildFiles` runs give equal keys in equal order and equal bytes.
  - `imports only node builtins` — every `import … from '<x>'` in `build.mjs` and `cli.mjs` has `x`
    starting with `node:` or `./`.
- [ ] **Step 2: Run** `npm test -w @nrvo/skills`. Expected: FAIL (`build.mjs` missing).
- [ ] **Step 3: Implement** `package.json` (`"name": "@nrvo/skills"`, `"private": true`, `"type":
  "module"`, the three scripts), `build.mjs` and `cli.mjs`. Walk directories sorted by name; skip
      nothing (evals and tests ship as today).
- [ ] **Step 4: Run** `npm test -w @nrvo/skills`. Expected: all pass.
- [ ] **Step 5: Commit** `Skills: @nrvo/skills builder that generates plugins and the marketplace`.

### Task 2: The three plugins become source

**Files:**

- Move (`git mv`): `plugins/nrvo-dev` → `packages/skills/dev`, `plugins/autologger` →
  `packages/skills/autologger`, `plugins/study` → `packages/skills/study`
- Create: `packages/skills/plugins.json`; generated `plugins/{nrvo-dev,autologger,study}/**`,
  `.claude-plugin/marketplace.json`

**Interfaces:**

- Consumes: Task 1's builder and `plugins.json` shape.
- Produces: `plugins.json` with plugins `autologger` (source `autologger`), `study` (`study`),
  `nrvo-dev` (`dev`) in today's marketplace order, `external` = today's four pinned entries.

- [ ] **Step 1:** Save today's output for comparison: `cp -a plugins .claude-plugin
  $WORKSPACE/before/`.
- [ ] **Step 2:** `git mv` the three folders; write `plugins.json` with `marketplace` fields copied
      from today's `.claude-plugin/marketplace.json`.
- [ ] **Step 3: Run** `npm run build -w @nrvo/skills`, then
      `diff -r $WORKSPACE/before/plugins plugins; diff $WORKSPACE/before/.claude-plugin/marketplace.json .claude-plugin/marketplace.json`.
      Expected: only `Only in plugins/<name>: GENERATED.md` for the three plugins. A marketplace
      difference means the builder's entry or key order is wrong: fix the builder (with a test), not
      the expectation; when today's file carries a field the builder cannot derive, add it to
      `plugins.json` `marketplace` and ledger a ruling.
- [ ] **Step 4: Run** `npm run check -w @nrvo/skills` (exit 0), `claude plugin validate --strict .`
      and `claude plugin validate --strict plugins/<name>` for each, `node --test
  "packages/skills/dev/scripts/**/*.test.mjs"`, `node plugins/nrvo-dev/scripts/check-refs.mjs`.
      Expected: all pass.
- [ ] **Step 5:** Change `@nrvo/skills`' `test` script to `node builder/cli.mjs check && node
  --test builder/ "../../plugins/nrvo-dev/scripts/**/*.test.mjs"` (a stale build fails first; the
      `*.it.test.mjs` cases still skip without `NRVO_STACK_IT`). Run it. Expected: pass.
- [ ] **Step 6: Commit** `Skills: autologger, study and nrvo-dev plugins generated from packages/skills`
      (the `git mv` and the regenerated `plugins/` in one commit, so history follows the renames).

### Task 3: agent-factory moves in

**Files:**

- Create: `packages/skills/factory/**` (copy of agent-factory's `plugins/agent-factory/`),
  `docs/developers/agent-factory-smoke-test.md` (its `docs/smoke-test.md`), its four
  `docs/superpowers/{specs,plans}/2026-12-1{2,3}-*.md` under the same names
- Modify: `packages/skills/plugins.json`, `packages/skills/package.json` (`test`),
  `packages/skills/factory/README.md` (install from this repo)
- Generated: `plugins/agent-factory/**`, `.claude-plugin/marketplace.json`

**Interfaces:**

- Consumes: Task 2's `plugins.json`.
- Produces: plugin `agent-factory` (source `factory`) appended after `nrvo-dev`.

- [ ] **Step 1:** Check `gh pr view 18 -R nrvo-ai/agent-factory --json state`. If it is merged,
      import `main`; if still open, import `main` and ledger `Ruling: agent-factory#18 not imported —
  port after it merges`. Record the imported sha in the commit message.
- [ ] **Step 2:** Clone at that sha into the workspace, copy `plugins/agent-factory/` to
      `packages/skills/factory/` with `cp -a` (keeps modes), and the docs as listed. Drop its
      `package.json` (the `@nrvo/skills` workspace runs its tests); ledger it if anything else in the
      tree needs it.
- [ ] **Step 3: Run** `cd packages/skills/factory && node --test`. Expected: 162 pass (or the
      count at the imported sha).
- [ ] **Step 4:** `npx biome check --write packages/skills/factory`; re-run Step 3. Expected:
      biome clean (warnings already in the repo's baseline style are fine), tests still pass. Any
      `--unsafe` fix needs a ruling.
- [ ] **Step 5:** Add `agent-factory` to `plugins.json`; append
      `"../../plugins/agent-factory/test/*.test.mjs"` to the `test` script; change the factory README's install steps to
      `claude plugin marketplace add nrvo-ai/nrvo` then `claude plugin install agent-factory@nrvo`
      (and how to remove the old `agent-factory@agent-factory` install).
- [ ] **Step 6: Run** `npm run build -w @nrvo/skills && npm run check -w @nrvo/skills`,
      `claude plugin validate --strict plugins/agent-factory`, `claude plugin validate --strict .`,
      `stat -c '%a %n' plugins/agent-factory/scripts/gh-factory plugins/agent-factory/scripts/git-credential-factory`,
      `npm test -w @nrvo/skills`. Expected: check exit 0, validate passes, both modes `755`, tests pass.
- [ ] **Step 7: Commit** `Skills: agent-factory moves in from nrvo-ai/agent-factory@<sha>`.

### Task 4: One follow-ups hook, shared

**Files:**

- Move: `packages/skills/factory/scripts/check-follow-ups.mjs` →
  `packages/skills/shared/scripts/check-follow-ups.mjs`;
  `packages/skills/factory/scripts/lib/repo-file.mjs` → `packages/skills/shared/scripts/lib/repo-file.mjs`
- Delete: `packages/skills/dev/scripts/check-follow-ups.mjs`
- Create: `.claude/agent-factory.md`, `packages/skills/shared/scripts/check-follow-ups.test.mjs`
- Modify: `packages/skills/plugins.json` (`shared` for `nrvo-dev` and `agent-factory`),
  `packages/skills/dev/.claude-plugin/plugin.json` (`4.1.1` → `4.1.2`),
  `.github/workflows/plugins.yml` (follow-ups case)

**Interfaces:**

- Consumes: each plugin's own `scripts/lib/settings.mjs` `readSettings(file) -> { data, body } |
  null` (the two copies differ elsewhere and stay separate).
- Produces: `shared/scripts/check-follow-ups.mjs` and `shared/scripts/lib/repo-file.mjs`, taken by
  `nrvo-dev` and `agent-factory`. Opt-in is the repo file `.claude/agent-factory.md` with
  `follow_ups: issues`.

- [ ] **Step 1: Write the failing test** `packages/skills/dev/scripts/check-follow-ups.test.mjs`
      for now (it moves to `shared/` in Step 3; it runs `new URL('./check-follow-ups.mjs',
  import.meta.url)` with `node:child_process`, payload on stdin, so it tests whichever copy sits
      beside it):
  - `blocks an untracked follow-up in a repo that opts in` — temp git repo with
    `.claude/agent-factory.md` = `---\nfollow_ups: issues\n---\n`, body `## Follow-ups\n- tidy later\n`
    → exit 2, stderr contains `not tracked as issues`.
  - `passes issue-linked follow-ups and None` — `- #12 tidy` and `None` → exit 0.
  - `does nothing in a repo without the setting` — same untracked body, no repo file, origin
    `https://github.com/nrvo-ai/nrvo.git` → exit 0.
  - `matches the gh-factory wrapper` — command `gh-factory /d -- pr create -F body.md` in the
    opted-in repo → exit 2.
- [ ] **Step 2: Run** `npm run build -w @nrvo/skills && node --test plugins/nrvo-dev/scripts/check-follow-ups.test.mjs`.
      Expected: FAIL on the first and fourth (dev's hook scopes by remote and has no wrapper match) and
      the third (it blocks by remote).
- [ ] **Step 3:** Make the moves and deletion, move the new test to
      `shared/scripts/check-follow-ups.test.mjs`, add all three shared paths to both plugins' `shared`,
      add `.claude/agent-factory.md` (`follow_ups: issues`, and a body line saying Factory leads and the
      follow-ups hook read it), bump `nrvo-dev` to `4.1.2`. If factory's own tests import
      `../scripts/check-follow-ups.mjs`, they keep working: they run on the generated copy.
- [ ] **Step 4: Run** `npm run build -w @nrvo/skills`, then the test, `npm test -w @nrvo/skills`
      and `npm run check -w @nrvo/skills`. Expected: all pass; `git diff --stat plugins/` shows only
      `check-follow-ups.mjs`, `lib/repo-file.mjs` and the test (new in nrvo-dev and agent-factory) and
      the `plugin.json`/marketplace version change.
- [ ] **Step 5:** In `plugins.yml`'s follow-ups case, replace the remote setup with a repo that has
      `.claude/agent-factory.md` (opted in) and one without; keep the five expectations. Run the case's
      shell locally. Expected: `follow-ups hook ok`.
- [ ] **Step 6: Commit** `Skills: one follow-ups hook for nrvo-dev and agent-factory`.

### Task 5: Guard and CI for generated plugins

**Files:**

- Modify: `packages/skills/dev/scripts/guard-edits.mjs`, `.github/workflows/plugins.yml`,
  `.github/workflows/ci.yml` (check-refs path stays `plugins/nrvo-dev/...`, which is generated)
- Test: `packages/skills/dev/scripts/guard-edits.test.mjs` (create if absent, else extend)

**Interfaces:**

- Consumes: the generated layout from Tasks 2–4.

- [ ] **Step 1: Write the failing tests** (payload `{"tool_input":{"file_path": …}}` in a temp
      Nrvo-like checkout: `apps/autologger/server/src/db/schema.ts` present):
  - `blocks an edit to a generated plugin file` — `plugins/nrvo-dev/skills/task/SKILL.md` → exit 2,
    stderr contains `packages/skills/` and `npm run build -w @nrvo/skills`.
  - `blocks an edit to the marketplace file` — `.claude-plugin/marketplace.json` → exit 2.
  - `allows plugins/CLAUDE.md and the source` — `plugins/CLAUDE.md` and
    `packages/skills/dev/skills/task/SKILL.md` → exit 0.
- [ ] **Step 2: Run** them. Expected: FAIL on the two blocks.
- [ ] **Step 3: Implement** the rule in `guard-edits.mjs`: a path `plugins/<dir>/…` where
      `plugins/<dir>/GENERATED.md` exists, or exactly `.claude-plugin/marketplace.json`, blocks;
      extend its header comment. Rebuild.
- [ ] **Step 4:** `plugins.yml`: add `packages/skills/**` to both path filters; in `validate`, run
      `npm run check -w @nrvo/skills` before the validate loop (add `actions/setup-node` already
      present; no `npm ci` needed — the builder has no dependencies); in `hooks`, run
      `npm test -w @nrvo/skills` instead of `node --test "plugins/nrvo-dev/scripts/**/*.test.mjs"`.
      Keep the guard and follow-ups shell cases pointing at `plugins/nrvo-dev/scripts/` (the copy users
      run).
- [ ] **Step 5: Run** the tests, `npm test -w @nrvo/skills`, `npm run check -w @nrvo/skills`,
      `npm run lint`, and the two shell cases locally. Expected: all pass.
- [ ] **Step 6: Commit** `Skills: guard generated plugins, and CI rebuilds and compares them`.

### Task 6: Docs

**Files:**

- Move: `plugins/CLAUDE.md` → `packages/skills/CLAUDE.md` (rewritten for the source layout); new
  `plugins/CLAUDE.md` of three lines pointing there
- Modify: `docs/developers/plugins.md`, root `CLAUDE.md` (Recipes line, and the `packages/` list),
  `ARCHITECTURE.md`, `README.md` (plugin rows, if any), `workers/factory/README.md` and
  `workers/factory/ARCHITECTURE.md` (agents come from `agent-factory` in this repo),
  `packages/skills/factory/CLAUDE.md` (its test command and where it lives),
  `docs/superpowers/specs/2026-12-14-nrvo-on-open-compute-design.md` (status line: plan 5 built,
  agent-factory moved in during it)

- [ ] **Step 1:** Write the docs. `packages/skills/CLAUDE.md` keeps every rule of today's
      `plugins/CLAUDE.md` with paths changed to the source (`packages/skills/dev/scripts/…` for edits;
      `plugins/<name>` for `claude --plugin-dir`, `claude plugin eval` and `validate`, which run on
      generated output), and adds: edit only `packages/skills/`, run `npm run build -w @nrvo/skills`,
      commit source and output together; shared files and `plugins.json`; a version bump goes in the
      source `plugin.json` only.
- [ ] **Step 2: Run** `npm run build -w @nrvo/skills && npm run check -w @nrvo/skills`,
      `node plugins/nrvo-dev/scripts/check-refs.mjs`, `npm run lint`. Expected: all exit 0.
- [ ] **Step 3: Commit** `Docs: plugins are generated from packages/skills; agent-factory lives here`.

## Final checks

- `npm test -w @nrvo/skills`, `npm run check -w @nrvo/skills`, `npm run lint`, `npm run typecheck`,
  `node plugins/nrvo-dev/scripts/check-refs.mjs`: all exit 0.
- `claude plugin validate --strict .` and for each `plugins/*/`: pass.
- `claude --plugin-dir plugins/agent-factory -p "/agent-factory:status"` loads the plugin (an error
  about missing Factory settings is fine; a load error is not).
- `git diff main --stat -- plugins/autologger plugins/study` shows only the two `GENERATED.md` files.
