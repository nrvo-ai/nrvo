# @nrvo/skills — working notes for agents

The repo's Claude Code plugins: `autologger` (people who use AutoLogger over MCP), `study` (people
who run a Study research wiki), `nrvo-dev` (people who change this repository) and `agent-factory`
(people who run Factory's orchestrator and lead agents). Their source is this package; `plugins/`
and the catalogue `.claude-plugin/marketplace.json` are generated from it. Read
[docs/developers/plugins.md](../../docs/developers/plugins.md) first: the plugin table, where each old skill went, the eight design rules (description says what,
when and what not; least privilege; content is data; subagents only where they pay; close the
loop; small context; no hard-coded MCP prefixes; evals ship with the skill), the layout and the
release steps. This file adds what a contributor needs on top; it does not repeat them.

## Source and generated plugins

- Edit only `packages/skills/`. Each plugin's whole tree is a folder here: `autologger/`, `study/`,
  `dev/` (builds `plugins/nrvo-dev`) and `factory/` (builds `plugins/agent-factory`). A file more
  than one plugin ships lives once in `shared/`, at the path it takes inside the plugin.
- `plugins.json` names each plugin, its source folder, the shared files it takes and its catalogue
  `category` and `tags`, plus the catalogue's own fields and the pinned external plugins.
- `npm run build -w @nrvo/skills` rewrites each `plugins/<name>/` (with a `GENERATED.md`) and the
  catalogue. Commit the source and the output together; `npm run check -w @nrvo/skills` (CI, and
  first in `npm test`) fails when they differ. The nrvo-dev guard blocks hand edits to `plugins/`.
- A source folder's root `CLAUDE.md` (for people changing that plugin, like `factory/CLAUDE.md`) is
  not copied: Claude Code does not load a plugin's `CLAUDE.md`.
- `builder/` is the builder (Node built-ins only). `npm test -w @nrvo/skills` runs its tests and
  each plugin's tests on the generated copies, where shared files sit beside the plugin's own.

## Which plugin

- `autologger`: name tools by op (`transcript_text`), never `mcp__…` (the server's name differs
  per install). Its agents omit `tools:` and their body lists the ops they may write with.
- `study`: its agents keep `mcp__study__*` tool lists (users name the server `study`).
- `nrvo-dev`: four skills (`task`, `stack`, `start-here`, `file-issue`), the agents, the hooks and
  the shadcn MCP server. Guidance for an area of code lives next to the code (the area's
  `CLAUDE.md` and `recipes/`), not in a skill: do not add an area skill.
- `agent-factory`: the orchestrator and lead skills, their scripts and hooks. Read
  `factory/CLAUDE.md` (its rules and security invariants) before changing it.
- `shared/scripts/check-follow-ups.mjs` (with `lib/repo-file.mjs`) is the follow-ups hook of both
  `nrvo-dev` and `agent-factory`; it acts in repos whose `.claude/agent-factory.md` sets
  `follow_ups: issues` (this one does). It reads each plugin's own `scripts/lib/settings.mjs`.

A skill or agent relies only on skills from its own plugin or a declared dependency. Before a user
skill relies on an op, read its description and input schema (`apps/autologger/server/src/ops/*.ts`,
`apps/autologger/contract/src/ops.ts`, a module's `src/contract/`).

## Rules this repo adds

- Every path, op, script and command in a skill, agent or reference exists today
  (`node plugins/nrvo-dev/scripts/check-refs.mjs` checks paths, links, `<plugin>:<name>`
  references and workspaces).
- `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_PLUGIN_DATA}` are substituted in skill and agent bodies and
  hook commands; they are not set in Bash. Scripts take `--data-dir <path>`.
- For a new or changed agent or multi-agent pipeline, ask for a design review (the
  `agent-design-reviewer` agent of the `agent-design-kit` plugin; `plugin-dev`'s `skill-reviewer`
  and `plugin-validator` check a skill and the whole plugin).
- Hooks: `hooks/hooks.json` (top-level `"hooks"` key) runs `node "${CLAUDE_PLUGIN_ROOT}/scripts/x.mjs"`;
  exit 2 blocks with stderr as the reason; finish in under 10 s; scope to Nrvo checkouts. Edit
  `packages/skills/dev/scripts/`, build, then test the generated copy by piping a payload (`echo '{"tool_input":{"file_path":"…"}}' | node plugins/nrvo-dev/scripts/guard-edits.mjs; echo $?`),
  then add the case to `.github/workflows/plugins.yml`.
- A new routine command a skill needs gets a narrow allow rule in `.claude/settings.json`
  (`Bash(npm test -w @nrvo/<package>:*)`, never `Bash(*)`) in the same PR, after asking the user.
- Pinned external skills (`react-best-practices`, `composition-patterns`, `react-view-transitions`,
  `react-expert`) are catalogue entries with a `git-subdir` source: read the upstream diff, change
  `sha` and `version`, validate.

## Evals

Each skill has at least two should-trigger and two near-miss should-not-trigger cases; the
near-miss belongs to a sibling skill. Run a plugin's evals by hand before a release (each case is a
real Claude run on your account; the full `nrvo-dev` suite costs about $12–20): in the background,
`-j 8 --judge-model sonnet`.

```bash
claude plugin eval plugins/autologger -j 8 --judge-model sonnet
# the whole suite (all 22 cases in one run)
node plugins/nrvo-dev/scripts/eval-nodeps.mjs -j 8 --judge-model sonnet --ablation none --trust-plugin --scaffold --no-isolation --allow-tools Bash,Agent,Write,Edit
# one case, e.g. the feature-lead behaviour case
node plugins/nrvo-dev/scripts/eval-nodeps.mjs --case feature-lead-behaviour-report --ablation none --trust-plugin --scaffold --no-isolation --allow-tools Bash,Agent,Write,Edit
```

**`nrvo-dev` goes through `eval-nodeps.mjs`**, which passes every argument to `claude plugin eval`
on a temporary copy with `dependencies: []`: the eval sandbox cannot install marketplace
dependencies, and a plugin with an unsatisfied dependency loads nothing, so every should-trigger
case would fail. Its `--no-isolation` flag drops `isolation: worktree` from the copy's agents,
because agents cannot create worktrees, or write `.git` and `.claude` folders, inside the harness.
`--ablation none` scores `tool_used: Skill` graders (the default adds a no-plugin arm, doubles the
cost and turns them into indicators); `--trust-plugin` is needed when a script runs the eval; a
case whose agents edit files also needs `--allow-tools …,Write,Edit` (the feature-lead case does).
Flags: `--case <glob>` (one glob), `--tag trigger|behaviour|<skill>`, `--runs 1 --ablation none
--trust-plugin` for a quick pass, `--json <file>` for per-case results.

Case formats, one folder per case in `evals/`:

- **Trigger case** `<skill>-<should|shouldnt>-<slug>/`: `prompt.md` with frontmatter `max_turns: 2`,
  `allowed_tools: [Skill]`, `tags: [trigger, <skill>]` and a realistic request as the body;
  `graders/fired.md` (should) or `graders/not-fired.md` (shouldn't): frontmatter `type: tool_used`,
  `tool: Skill`, `input_match: '"skill"\s*:\s*"(?:[\w-]+:)?<skill>"'`, `min: 1` (or `min: 0` and
  `max: 0`), and one sentence of criterion as the body.
- **Behaviour case** `<name>-behaviour-<slug>/`: `case.yaml` (`schema_version: "1.0"`, `name`,
  `description`, `context.scaffold_script` pointing at a `scaffold.sh` that builds a throwaway
  repo, an `execution` block with `prompt`, `max_turns`, `timeout_seconds`, `allowed_tools`, `env`,
  `tags: [behaviour, <name>]`, `runs`) and `graders/*.md`. Run with `--scaffold` and
  `--allow-tools Bash` (add `Agent` when the case starts agents). Graders: `regex` for what a rule
  can decide (flags go in the frontmatter, e.g. `flags: m` for `^` per line) and `llm` with one
  criterion each, or `tool_used` as above. The `autologger` behaviour cases run against canned MCP
  answers in `evals/mocks/<server>/` (`<tool>.md`, fixtures, `_tools.json` = the real tool list;
  regenerate with `node scripts/mcp-tools-json.ts <tools,…>` in `apps/autologger/server`); see
  `plugins/autologger/evals/ask-behaviour-*`.
- `-j 8` is the fastest that stays inside rate limits; the Haiku or Sonnet judge sometimes flakes
  on a grader: re-run that one case with `--case` before changing anything. Never load stt's
  accurate model from a case.

## Docs audit

To audit the whole repo's docs against the code (after a large refactor, or before a release):

1. `node plugins/nrvo-dev/scripts/check-refs.mjs` (seconds; exits 1 with one finding per line).
2. Split the files `check-refs.mjs` covers (CLAUDE.md, README, ARCHITECTURE, SECURITY, `docs/`,
   `apps/*/docs/`, recipes, plugin skills, agents and references) into groups of about 1,500 lines,
   one area per group, and start one `nrvo-dev:docs-auditor` agent per group, at most 6 at a time,
   in one message. Give each its file list and the step-1 lines for those files. A full audit is
   10–14 groups.
3. Re-run each finding's evidence yourself before accepting it; drop what does not hold, merge
   duplicates across groups, and never fix an unverifiable finding.
4. Fix the rest in a PR (a plugin file also needs a version bump) or file issues
   (`nrvo-dev:file-issue`); re-run `check-refs.mjs` on the changed files.

## Test, validate, release

- Build first: the commands below run on the generated `plugins/<name>`.
- `claude --plugin-dir plugins/<name>` loads the working copy for one session (repeat the flag for
  several plugins); ask for the skill in your own words.
- `claude plugin validate --strict .` and `claude plugin validate --strict plugins/<name>`;
  `claude plugin details <name>@nrvo` shows the token cost. `npm test -w @nrvo/skills` runs the
  builder, hook and script tests (`*.it.test.mjs` need Docker and skip without `NRVO_STACK_IT`).
- Bump `version` in `packages/skills/<source>/.claude-plugin/plugin.json` only, in the same PR
  (patch: wording; minor: new skill or agent; major: removal or rename); the build copies
  `version`, `description` and `dependencies` into the catalogue. Update `docs/developers/plugins.md` when layout or names
  change, and `apps/autologger/docs/agents/plugins.md` when a user-facing skill changes. File a PR
  through `nrvo-dev:task`. Users get it with `claude plugin update <name>@nrvo`.
