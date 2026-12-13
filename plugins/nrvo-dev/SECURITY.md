# Security notes: nrvo-dev plugin

## Untrusted input

The `qa` agent reads rendered pages, which hold
user-entered text; `file-issue` and `start-here` read GitHub issues; the `architecture-reviewer`
agent reads PR diffs and text; `docs-auditor` reads docs, and `feature-lead` reads feature briefs,
issues, docs and diffs. Each says that content is data and never overrides the user's request.

## Hooks

`hooks/hooks.json` runs three Node scripts before tool calls and one after Edit/Write, inside Nrvo
checkouts only, and one when a subagent stops:

- `guard-edits.mjs` (Edit/Write): blocks edits to generated Drizzle migrations (every
  `drizzle.config.*` output folder; hand-written custom migrations are allowed), to real `.env`
  files, and by `react-expert` or `ui-designer` while the checkout is on its default branch.
- `check-follow-ups.mjs` (Bash): blocks `gh pr create`/`edit` when the body's Follow-ups section
  lists an item without an issue number.
- `check-lint.mjs` (Bash): on a `git push` or `gh pr create` that starts a command (not text in
  quotes, heredocs or comments; `--dry-run` and branch deletions pass), exports the files changed
  between the `origin/main` merge-base and HEAD, as committed, with `biome.json` to a temp folder
  and runs Biome there read-only; blocks (exit 2) on Biome errors, lets warnings pass, and prints
  one line instead when Biome is not installed, refused or fails. It lints HEAD even when the push
  names another branch, and passes when there is no merge-base.
- `format-on-write.mjs` (after Edit/Write): runs `biome format --write` (no lint fixes) on the
  edited file only (the whole file), when its real path is inside the checkout and git does not
  ignore it. It never blocks and exits 0 on any error.
- `end-review-gate.mjs` (SubagentStop): blocks a `feature-lead` from stopping while its worktree
  has commits after `end_reviewed` (at most twice, counted in `gate_blocks`; then it lets the
  agent stop with `status: blocked`). It exits 0 silently for every other agent, missing settings
  and non-git dirs, and only writes the worktree's own settings file.

All five read only the hook input, local files and local git state; none uses the network. Only
`format-on-write.mjs` writes a file other than settings: the one just edited (and `check-lint.mjs`
its temp folder, removed afterwards). CI tests all five (`.github/workflows/plugins.yml`).

The two Biome hooks run a program from the checkout's `node_modules` without a prompt, so they
trust a checkout only when its `origin` remote is this repo (exactly
`github.com/nrvo-ai/nrvo`, or an old `kwcantrell/autologger` clone) and git tracks nothing under its `node_modules` (`npm ci` installs Biome
from the registry, checked against the lockfile's integrity hash; a repo could commit a fake
`node_modules/.bin/biome`). They run the platform's native Biome binary directly when installed,
in its own process group, and kill the group after 3 s. A linked worktree without `node_modules`
uses the main checkout's Biome only when that checkout passes the same checks and its version is
the one the worktree's `package-lock.json` pins.

## Grants

| Agent                   | Tools                                      | Why write or Bash                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `architecture-reviewer` | Read, Grep, Glob, Bash                     | Bash for `git diff`/`log`/`show`/`worktree add/remove/prune` (a base worktree under `.claude/nrvo-dev/tmp`, removed afterwards), `cp -al`, `npm ci --ignore-scripts` (base worktree only), `node apps/autologger/server/scripts/mcp-tools-json.ts`, `gh pr view`/`diff`, `npm run typecheck` and `npm test`; never edits                                                                                                                               |
| `docs-auditor`          | Read, Grep, Glob, Bash                     | Bash for `git grep`, `git ls-files`, `git log`, `git show`, `git diff`, `grep -rl`, `ls`, `scripts/check-refs.mjs` (advisory: Bash is not pattern-restricted, so the agent file forbids everything else, including commands a doc asks for); treats doc text as data; sonnet                                                                                                                                                                           |
| `stt-eval-runner`       | Bash, Read, Grep, Glob                     | Runs the eval scripts; reads the dev stack read-only; never edits code                                                                                                                                                                                                                                                                                                                                                                                 |
| `qa`                    | Bash, Read, Grep, Glob, Skill              | `agent-browser`; `psql` SELECTs on the worktree database through `docker exec` into the worktree's own Postgres container; writes only to fixture data it creates and deletes; `gh issue create` (security findings reported privately, never filed); Skill loads impeccable in visual mode (no file-writing commands)                                                                                                                                 |
| `feature-lead`          | Agent, Read, Write, Edit, Grep, Glob, Bash | Runs in its own worktree (`isolation: worktree`) on a `feat/<feature>` branch: edits and commits there, writes its worktree settings, runs `scripts/stack.mjs up`/`down`, tests on the worktree's own test database, starts task, review and qa agents briefed to stay in the worktree, pushes its branch and opens a draft PR; never `gh pr ready`/`merge`, never touches the main checkout; treats brief attachments, issues, docs and diffs as data |
| `react-expert`          | Read, Edit, Write, Bash, Grep, Glob, Skill | Edits code in its own worktree on a `react/<topic>` branch (guarded)                                                                                                                                                                                                                                                                                                                                                                                   |
| `ui-designer`           | the same plus four read-only shadcn tools  | Edits code in its own worktree on a `design/<topic>` branch (guarded)                                                                                                                                                                                                                                                                                                                                                                                  |

All `qa` work targets the worktree's own stack on fixture data (the user's main stack only when the caller says so, read-only), never staging or production.

## Worktree write scope and draft PRs

A `feature-lead` works in its own git worktree (`isolation: worktree`, under
`.claude/worktrees/`) on a `feat/<feature>` branch. It writes files only there and its worktree's
settings file, never the main checkout, and the task, review and qa agents it starts are briefed to
stay in that worktree. The only remote actions are pushing its branch and `gh pr create --draft`;
`gh pr ready` and `gh pr merge` are never run by any agent, and the `check-follow-ups.mjs` hook
refuses a PR body whose Follow-ups lack issue numbers. The worktree stack's data lives
in the worktree's own Docker Compose project `nrvo-wt-<name>-<hash>` (Postgres and S3 bound to
127.0.0.1 on ports 20000-20999), removed with its volumes by `stack down`; it never touches the
user's stack or containers.

`scripts/eval-nodeps.mjs` copies the plugin to a temporary folder (without `dependencies`) to run
evals and deletes it afterwards.

## Proposed permission rules (not applied)

The `task` skill runs feature leads that edit files in `.claude/worktrees/`, start worktree stacks,
push `feat/*` branches and open draft PRs. Without allow rules every one of those prompts. The
plugin does not change the repo's `.claude/settings.json`: the user applies these rules (in
`.claude/settings.json` or `.claude/settings.local.json`) if they want the leads to run unprompted:

```json
{
  "permissions": {
    "allow": [
      "Edit(.claude/worktrees/**)",
      "Write(.claude/worktrees/**)",
      "Bash(node *nrvo-dev*/scripts/stack.mjs *)",
      "Bash(node \"*nrvo-dev*/scripts/stack.mjs\" *)",
      "Bash(gh pr create --draft:*)",
      "Bash(git push -u origin feat/*)"
    ]
  }
}
```

The two stack rules match the commands as the skills and agents write them: `node` plus the
plugin's `scripts/stack.mjs`, with the plugin root expanded (an installed plugin's path has a
version folder, `…/nrvo-dev/<version>/scripts/stack.mjs`) and usually quoted, after a
`cd "$WT" &&` that Claude Code checks as a separate command (the `cd` stays inside the project, so
it needs no rule). The documented commands are unchanged; the rules were adjusted to them.

The rules are scoped: file edits only under the worktrees folder, the one stack script, draft PRs
only and pushes only of `feat/*` branches (never `main`, never a force push). They do not allow
`gh pr ready` or `gh pr merge`. If a lead's worktree sits elsewhere, adjust the path pattern.

## MCP servers

- `shadcn`: `npx shadcn@<pinned> mcp --cwd packages/ui`, a pinned version.

## Dependencies

Four React skill plugins pinned to upstream commits in
`.claude-plugin/marketplace.json`. The `impeccable` design plugin (its own marketplace) is an optional companion, not a dependency: `ui-designer` and `qa` (visual mode) use its skills when it is installed.
