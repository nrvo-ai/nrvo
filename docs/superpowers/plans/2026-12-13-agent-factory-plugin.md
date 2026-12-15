# agent-factory Plugin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the `agent-factory` Claude Code plugin. It turns one `claude` session into the
factory's orchestrator and starts one tmux lead per Factory card. Also make the two small Factory
changes the plugin needs, on #629.

**Architecture:**

- The plugin lives in `nrvo-ai/agent-factory`, which becomes a marketplace.
- The model talks to Factory through its MCP tools.
- The plugin's own Node scripts (monitor, launcher, credential helper, hooks, status/stop) call
  `/api/rpc` with a bearer token. Bearer callers get the MCP surface, so they can call every
  agent op, including `github.token`.
- A plugin monitor (`factory-inbox`) wakes idle sessions.
- Leads run in the factory's own clones, in auto mode with the sandbox on.

**Tech Stack:**

- Plugin: Node ≥ 22 ES modules with no dependencies, tested with `node --test`; Markdown skills
  and agents; JSON plugin config.
- Factory side: TypeScript, Vitest against Postgres (existing).

**Spec:** `docs/superpowers/specs/2026-12-13-agent-factory-plugin-design.md`. Read it before any
task. The service it talks to is
`docs/superpowers/specs/2026-12-12-factory-board-service-design.md`.

**Where the code goes:**

- **Task 1** is in the nrvo worktree `/home/ymh/nrvo/.claude/worktrees/factory-app`, branch
  `feat/factory-app`, PR #629. Commit there, and never push: pushing updates the PR, and the
  controller asks the user first.
- **Tasks 2–9** are in this repo, on a branch `feat/plugin` in a worktree created at execution.
  The plugin root is `plugins/agent-factory/`.

## Global Constraints

- **Names.** Plugin name `agent-factory`; marketplace name `agent-factory`. Skills `orchestrate`,
  `lead`, `status`, `stop`. Monitor name `factory-inbox`, description `Factory inbox`. MCP server
  name `factory`.
- **userConfig.**
  - `factory_url` (string, required, the base URL with no trailing slash)
  - `factory_token` (string, `sensitive: true`, a Factory personal access token)
- **State file.** `.claude/agent-factory.local.md` (YAML frontmatter, then a body; mode 0600),
  with `role: orchestrator | lead`. Field names are exactly as in the spec's "State files"
  section.
- **Credentials.** `<CLAUDE_PLUGIN_DATA>/credentials.json` =
  `{ "factoryUrl": "...", "token": "..." }`, mode 0600. Only the SessionStart hook writes it.
- **Token cache.** `$(git rev-parse --git-dir)/agent-factory-token` =
  `{ "token", "expiresAt", "repoFullName" }`, mode 0600. Refresh when less than 10 min is left.
- **Monitor line formats** (exact):
  - `factory: <kind> on <repoFullName>#<number> (card <cardId>, message <id>). Read it with inbox_wait, then inbox_ack.`
  - `factory: cannot reach Factory (<status>), retrying`
  - `factory: lead parked`
  - `factory: reconcile tick`
- **Monitor timing.**
  - `inbox.wait` with `waitSec: 55`.
  - Heartbeat every 60 s.
  - Backoff 5 s, doubling, capped at 60 s. Warn after 3 consecutive failures.
  - Re-nudge an unacked message after 10 min.
  - Reconcile tick every 30 min (orchestrator only).
- **Limits.**
  - `max_leads` defaults to 3. The feature name is kebab-case, matches
    `^[a-z0-9][a-z0-9-]{0,40}$`, and the label is `lead:<feature>`.
  - tmux session `af-<feature>`. Branch `feat/<feature>`.
  - `clones_dir` defaults to `~/.agent-factory/repos`. The factory's bare cache lives at
    `<clones_dir>/<owner>/<repo>.git` (only the launcher writes it; never gc'd or pruned). Each
    lead has its own clone at `<clones_dir>/<owner>/<repo>/af-<feature>`, borrowing the cache's
    objects (`git clone --shared`). (Ruling R16 replaced the earlier shared clone plus worktree.)
- **Never on a command line.** Agent keys, the Factory token and GitHub tokens never appear on a
  command line (argv), in git, in PR text or in logs.
- **Lead settings** (`<leadDir>/.claude/settings.local.json`):
  - sandbox `enabled: true`, `autoAllowBashIfSandboxed: true`
  - `excludedCommands: ["docker *", "docker compose *"]`
  - `network.allowedDomains`: `github.com`, `api.github.com`, `*.githubusercontent.com`,
    `registry.npmjs.org`, the Factory host, plus the repo file's `allowed_domains`
  - `filesystem.allowWrite`: the npm cache folder (the lead's clone is its working folder)
  - `filesystem.denyRead`: the person's git and gh credential files and config
  - `permissions.deny`: `Bash(git push --force*)`, `Bash(gh pr merge*)`, `Bash(gh pr ready*)`,
    the same for the `gh-factory` wrapper, and `Read(…)` rules for the person's credential files
- **Factory error codes** the scripts branch on: `not_found`, `conflict`, `bad_request`,
  `unavailable`, `forbidden`, `unauthenticated`. The RPC envelope is
  `{ ok: true, data } | { ok: false, error: { code, message } }`.
- **Commits.**
  - This repo: `Plugin: <imperative>`. The nrvo repo: `Factory: <imperative>`.
  - Each has a body giving the why, a blank line, then
    `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Factory restarts or the network drops while the monitor is waiting.** The monitor keeps
   running, warns once after 3 failures, and wakes the session when the next message arrives.
   Pinned in Task 4 (`recovers after the server comes back`).
2. **The same unacked message comes back on every `inbox.wait`.** The session isn't woken every
   55 s for it; only once, then again after 10 min. Pinned in Task 4 (`prints a message once,
   then nudges after 10 minutes`).
3. **A feature name collides with an existing label, lead folder or tmux session.** The launcher
   picks `-2`, `-3` instead of failing or clobbering. Pinned in Task 6 (`picks a free suffix`).
4. **The person's own git credentials are configured globally** (`credential.helper` in
   `~/.gitconfig`). A factory clone still never uses them. Pinned in Task 6 (`factory clone
   ignores global credential helpers`).
5. **A session starts in a folder with no `.local.md`, or a malformed one.** No noise, no crash,
   no Factory calls. Pinned in Task 4 (`stays silent without a lead or orchestrator file`) and
   Task 2 (`readAgent ignores a malformed file`).

---

### Task 1: Factory changes for the plugin (nrvo, on #629)

**Files** (in `/home/ymh/nrvo/.claude/worktrees/factory-app`):

- Modify: `apps/factory/server/src/ops/cards.ts` (`cards.claim`)
- Modify: `apps/factory/server/src/mcp.ts` (`FACTORY_INSTRUCTIONS`)
- Test: `apps/factory/server/src/agents.test.ts`, `apps/factory/server/src/factory.test.ts`

**Interfaces:**

- Produces: `cards.claim` also claims a card when **all** of these hold:
  - `lane = 'starting'`
  - `leadId IS NULL`
  - its `orchestratorId` points at an orchestrator with `retiredAt` set
  - `held = false`

  It's one conditional UPDATE, recorded, and the description mentions re-claiming.

- [ ] **Step 1: Write the failing tests.**
  - `agents.test.ts: 're-claims a starting card left by a retired orchestrator'`: O1 claims a
    card. O2 registers, which retires O1. `cards.claim` by O2 → `ok`, with
    `orchestratorId === O2`.
  - `'does not steal a starting card from a live orchestrator or with a lead'`: both → `conflict`.
  - `factory.test.ts: 'instructions describe the plugin wake model'`: `FACTORY_INSTRUCTIONS`
    contains `Monitor event`, contains `without waitSec`, and contains no `waitSec 55`.
- [ ] **Step 2: Run them:** `cd apps/factory/server && TEST_DATABASE_URL=postgres://autologger:autologger@localhost:54349/autologger_test npx vitest run src/agents.test.ts src/factory.test.ts`.
      Expected: FAIL (3 tests).
- [ ] **Step 3: Implement.**
  - `cards.claim`'s WHERE becomes `lane='requested' OR (lane='starting' AND lead_id IS NULL AND
    orchestrator_id IN (SELECT id FROM orchestrators WHERE retired_at IS NOT NULL))`, plus
    `held=false`.
  - Rewrite three paragraphs of `FACTORY_INSTRUCTIONS`:
    1. **Waiting.** With the agent-factory plugin, a monitor wakes you with a
       `Monitor event: factory: …` line. Then call `inbox_wait` without `waitSec`, act, and call
       `inbox_ack`. Without the plugin, `waitSec` up to 55 still works.
    2. **`stop`.** Commit your work. Push only if the plugin's cached GitHub token is still
       valid, then comment "stopped". Then exit.
    3. **GitHub tokens.** With the plugin, git and `gh` get tokens from its credential helper.
       Don't call `github_token` yourself, and never print a token.

    Keep every other paragraph.
- [ ] **Step 4: Run them again,** then the full factory suite. Expected: all pass (≥ 107).
- [ ] **Step 5: Commit:** `Factory: re-claim stranded cards; instructions for the agent-factory plugin`.

---

### Task 2: Plugin scaffold, settings library, credentials hook

**Files** (in this repo):

- Create: `.claude-plugin/marketplace.json` (`name: agent-factory`, `owner: { name: "nrvo-ai" }`,
  one plugin with source `./plugins/agent-factory`)
- Create: `plugins/agent-factory/.claude-plugin/plugin.json`: name, version `0.1.0`,
  description, the userConfig from the Global Constraints, `experimental.monitors:
  "./monitors/monitors.json"`
- Create: `plugins/agent-factory/.mcp.json`:
  `{ "mcpServers": { "factory": { "type": "http", "url": "${user_config.factory_url}/mcp", "headers": { "Authorization": "Bearer ${user_config.factory_token}" } } } }`
- Create: `plugins/agent-factory/package.json`: `"type": "module"`,
  `"scripts": { "test": "node --test" }`, no dependencies
- Create: `plugins/agent-factory/scripts/lib/settings.mjs`: copied from
  `/home/ymh/nrvo/plugins/nrvo-dev/scripts/lib/settings.mjs`, with nrvo-only helpers removed
- Create: `plugins/agent-factory/scripts/lib/agent.mjs`
- Create: `plugins/agent-factory/scripts/write-credentials.mjs`
- Create: `plugins/agent-factory/hooks/hooks.json`
- Test: `plugins/agent-factory/test/settings.test.mjs`, `test/agent.test.mjs`,
  `test/write-credentials.test.mjs`

**Interfaces:**

- **Produces, in `scripts/lib/settings.mjs`:**
  - `readSettings(file) → { data: object, body: string } | null`
  - `writeSettings(file, data, body = '')`, atomic: temp file then rename, mode 0600
- **Produces, in `scripts/lib/agent.mjs`:**
  - `STATE_FILE = '.claude/agent-factory.local.md'`
  - `readAgent(dir) → { role, id, key, file, data } | null`
    - `id` is `orchestrator_id` or `lead_id`, depending on `role`.
    - Returns null for a missing file, a malformed file, an unknown role, or a missing id or key.
  - `agentRef(agent) → { orchestratorId, key } | { leadId, key }`
  - `loadCredentials(dataDir) → { factoryUrl, token } | null`
- **Produces, in `scripts/write-credentials.mjs`:** a SessionStart hook command.
  - Reads `CLAUDE_PLUGIN_OPTION_FACTORY_URL`, `CLAUDE_PLUGIN_OPTION_FACTORY_TOKEN` and
    `CLAUDE_PLUGIN_DATA` from its environment.
  - Writes credentials when both options are set.
  - Exit code is always 0. It prints nothing.
- **`hooks/hooks.json`:**
  `SessionStart → node "${CLAUDE_PLUGIN_ROOT}/scripts/write-credentials.mjs"`, timeout 10. Task 7
  adds more hooks to this file.

- [ ] **Step 1: Write the failing tests.**
  - `settings round-trips data and body and writes 0600`
  - `readAgent reads an orchestrator and a lead`
  - `readAgent ignores a malformed file`: frontmatter that isn't YAML → null, and no throw
  - `loadCredentials returns null without the file`
  - `write-credentials writes 0600 JSON from the plugin options and never prints`: spawn the
    script with the env set; stdout and stderr are empty
  - `write-credentials does nothing when an option is missing`
- [ ] **Step 2: Run:** `cd plugins/agent-factory && node --test`. Expected: FAIL.
- [ ] **Step 3: Implement** the files listed above.
- [ ] **Step 4: Run again.** Expected: PASS. Also run `claude plugin validate plugins/agent-factory`.
      Expected: no errors. A warning about the missing monitors file is fine until Task 4.
- [ ] **Step 5: Verify manually** that a SessionStart hook receives
      `CLAUDE_PLUGIN_OPTION_FACTORY_TOKEN` (a sensitive option).
  1. Run a throwaway session with `claude --plugin-dir plugins/agent-factory`, after setting the
     options in `/plugin`.
  2. Check that `credentials.json` appears.
  3. If sensitive options are not passed, record that in the report and stop: the controller
     rules on a fallback.
- [ ] **Step 6: Commit:** `Plugin: scaffold agent-factory with settings and credentials`.

---

### Task 3: Factory RPC client and fake Factory server for tests

**Files:**

- Create: `plugins/agent-factory/scripts/lib/rpc.mjs`
- Create: `plugins/agent-factory/test/fake-factory.mjs` (test helper)
- Test: `plugins/agent-factory/test/rpc.test.mjs`

**Interfaces:**

- **Produces, in `scripts/lib/rpc.mjs`:**
  - `class FactoryError extends Error { code: string; status: number }`
  - `async rpc(creds: {factoryUrl, token}, op: string, input: object, opts?: { fetchImpl?, signal?, timeoutMs? }) → data`
    - POSTs `${factoryUrl}/api/rpc/${op}` with `Authorization: Bearer`.
    - Throws `FactoryError` with the envelope's code, or code `unavailable` on a network error
      or a non-JSON reply.
    - Default `timeoutMs` is 70 000.
- **Produces, in `test/fake-factory.mjs`:**
  - `startFakeFactory(handlers: Record<op, (input) => data | {error:{code,message}, status}>) → { url, calls: {op, input, auth}[], setHandler(op, fn), close() }`
  - Each handler may return a Promise, to simulate long-polls.

- [ ] **Step 1: Write the failing tests:**
  - `rpc posts the op with the bearer token and returns data`
  - `rpc throws FactoryError with the envelope code`
  - `rpc maps a refused connection to unavailable`
  - `rpc never puts the token in the error message`
- [ ] **Step 2: Run:** `node --test test/rpc.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit:** `Plugin: Factory RPC client`.

---

### Task 4: The `factory-inbox` monitor

**Files:**

- Create: `plugins/agent-factory/scripts/inbox-monitor.mjs`
- Create: `plugins/agent-factory/monitors/monitors.json`: the entry from the spec, with command
  `node "${CLAUDE_PLUGIN_ROOT}/scripts/inbox-monitor.mjs" "${CLAUDE_PLUGIN_DATA}"`
- Test: `plugins/agent-factory/test/inbox-monitor.test.mjs`

**Interfaces:**

- Consumes: `readAgent`, `agentRef`, `loadCredentials` (Task 2) and `rpc` (Task 3).
- **Produces:**
  - `runMonitor({ cwd, dataDir, out: (line) => void, now?: () => number, sleep?: (ms) => Promise, rpcImpl?, signal? }) → Promise<'no-agent' | 'parked' | 'aborted'>`
  - The file's main block calls it with `process.cwd()`, `argv[2]` and `console.log`.
- **Behaviour:**
  - **No agent file or no credentials:** returns `'no-agent'` at once and prints nothing. The
    main block then stays alive and silent (`setInterval` no-op), so the session never sees
    "stream ended". This is the spec's builder choice, made here.
  - **Loop:**
    - Calls `inbox.wait { agent: agentRef, waitSec: 55 }`.
    - Prints the message line for each returned message not printed in the last 10 min, then
      remembers its id with the time.
    - Calls the heartbeat op (`orchestrator.heartbeat {orchestratorId,key}` or
      `leads.heartbeat {lead:{leadId,key}}`) when 60 s have passed since the last one.
    - Orchestrator only: prints `factory: reconcile tick` every 30 min, the first one 30 min
      after start.
  - **Errors:**
    - A heartbeat `not_found` for a lead: print `factory: lead parked` and return `'parked'`.
      The main block then exits.
    - Any other error: sleep with backoff (5 s doubling to 60 s).
    - On the 3rd consecutive failure, print `factory: cannot reach Factory (<code>), retrying`
      once. It resets after a success.

- [ ] **Step 1: Write the failing tests,** using `startFakeFactory` with an injected `now` and
      `sleep`:
  - `stays silent without a lead or orchestrator file`: returns `'no-agent'`, zero lines, zero
    calls
  - `prints one line per message in the exact format`
  - `prints a message once, then nudges after 10 minutes`: the same message returned three times
    in a row means one line; advance `now` by 10 min and it's printed again
  - `sends a heartbeat every 60 seconds`
  - `a parked lead prints once and stops`
  - `recovers after the server comes back`: 3 failures then success means one warning line, then
    the message line
  - `the orchestrator prints a reconcile tick every 30 minutes; a lead never does`
- [ ] **Step 2: Run:** `node --test test/inbox-monitor.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run again.** Expected: PASS. Also run `claude plugin validate plugins/agent-factory`.
      Expected: clean.
- [ ] **Step 5: Commit:** `Plugin: factory-inbox monitor`.

---

### Task 5: Git credential helper and `gh` wrapper

**Files:**

- Create: `plugins/agent-factory/scripts/lib/token.mjs`
- Create: `plugins/agent-factory/scripts/git-credential-factory` (executable; a node shebang)
- Create: `plugins/agent-factory/scripts/gh-factory` (executable)
- Test: `plugins/agent-factory/test/token.test.mjs`

**Interfaces:**

- Consumes: `readAgent` and `loadCredentials` (Task 2), `rpc` (Task 3).
- **Produces, in `scripts/lib/token.mjs`:**
  `async leadToken({ worktree, dataDir, now?, rpcImpl? }) → { token, expiresAt, repoFullName }`
  - Reads the cache at `<git-dir>/agent-factory-token`, where git-dir comes from
    `git -C <worktree> rev-parse --git-dir` (`worktree` is the lead's folder, its own clone).
  - Uses the cache if more than 10 min is left. Otherwise calls `github.token { lead }` and
    rewrites the cache (0600).
  - Throws a `FactoryError` (e.g. `not_found` for a parked or retired lead).
- **`git-credential-factory <dataDir>`:** the git credential protocol.
  - On `get` for host `github.com`: print `username=x-access-token` and `password=<token>`.
  - Ignore `store` and `erase`.
  - On any error, print nothing and exit 0, so git falls through and fails.
  - The lead's folder is `process.cwd()`. git runs helpers in the repo.
- **`gh-factory <dataDir> -- <gh args…>`:** runs `gh` with `GH_TOKEN` set in its environment,
  never as an argument. Passes the exit code through.

- [ ] **Step 1: Write the failing tests** (a temp git repo, plus a fake Factory):
  - `mints and caches a token at the per-worktree git dir with 0600`: in a real `git worktree`,
    the cache lands under `.git/worktrees/<name>/`. (Leads now have their own clone, so in use
    the cache is `<leadDir>/.git/agent-factory-token`; `rev-parse --git-dir` covers both.)
  - `reuses a cached token with more than 10 minutes left; refreshes otherwise`
  - `the credential helper answers get for github.com only`
  - `the credential helper prints nothing on not_found`
  - `gh-factory passes GH_TOKEN in the environment, not argv`: use a fake `gh` on PATH that
    prints its env and argv
- [ ] **Step 2: Run:** `node --test test/token.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit:** `Plugin: lead git credentials and gh wrapper`.

---

### Task 6: The launcher

**Files:**

- Create: `plugins/agent-factory/scripts/launch-lead.mjs`
- Create: `plugins/agent-factory/scripts/lib/lead-settings.mjs`
- Test: `plugins/agent-factory/test/launch-lead.test.mjs`

**Interfaces:**

- Consumes: Tasks 2, 3 and 5. The helper path is `<pluginRoot>/scripts/git-credential-factory`.
- **Produces, in `scripts/lib/lead-settings.mjs`:**
  `leadSettings({ factoryHost, extraDomains, home? }) → object`, the settings JSON from the
  Global Constraints.
- **Produces, in `scripts/launch-lead.mjs`:**
  `async launchLead({ orchestratorDir, cardId, feature, pluginRoot, dataDir, exec?, rpcImpl?, home? }) → { leadId, label, worktree, tmuxSession }`
  (`worktree` is the lead's folder, `<clones_dir>/<owner>/<repo>/af-<feature>`).
  The CLI form is `node launch-lead.mjs <orchestratorDir> <cardId> <feature>`. It prints the
  result as JSON (no key) and exits 1 with a message on failure.
- **Steps, in order:**
  1. **Card and orchestrator.** Read the orchestrator file; `cards.get { cardId }`.
  2. **Free feature name.** Pick the first of `feature`, `feature-2`, `feature-3`, … that has no
     existing lead folder and no tmux session.
  3. **Register.** `leads.register` with `orchestrator`, `cardId`, `feature`,
     `branch: feat/<feature>`, `host`, `tmuxSession: af-<feature>`, and `prNumber` when the
     card's source is `pr`. On a `conflict` about the label, move to the next suffix (max 5).
  4. **Factory cache** (as built, ruling R16). At `<clones_dir>/<owner>/<repo>.git`: a bare repo,
     created on first use. Mint the lead's token with `github.token`, then `ls-remote` (default
     branch; the PR's head branch for adoption) and `fetch --prune --no-auto-gc` into it. Every
     launcher git call runs with `GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1`, no hooks,
     no fsmonitor, no credential helper, https only, and the token as an `http.extraHeader` in
     `GIT_CONFIG_*` environment variables (ruling R9), never on argv or in a config file.
  5. **The lead's own clone.** `git clone --shared --no-checkout <cache> <clones_dir>/<owner>/<repo>/af-<feature>`,
     then in its local config: the remote `https://github.com/<repo>.git`, `user.name`
     `agent-factory[bot]`, `credential.helper` set to `""` and then `!node <helper> <dataDir>`,
     and a checkout of `feat/<feature>` from `origin/<default>` (or the PR's head branch for
     adoption). After this the launcher never runs git in the lead's clone again.
  6. **Lead files.**
     - Write the lead's `.local.md` (spec fields plus `default_branch`; `status: planning`) and
       `.claude/settings.local.json` (`leadSettings`).
     - Add `.claude/*.local.md` and `.claude/settings.local.json` to `<leadDir>/.git/info/exclude`.
     - Add the lead's folder to `<orchestratorDir>/.claude/agent-factory/leads.json`.
     - Make sure Claude Code trusts the lead's folder (`trust_clones`), or block the card with
       "trust needed".
  7. **tmux.** `tmux new-session -d -s af-<feature> -c <leadDir> env … claude --permission-mode auto "You are a factory lead. Run /agent-factory:lead."`
     (`env …` removes the person's credentials and sets `GIT_CONFIG_GLOBAL=/dev/null`,
     `GIT_CONFIG_NOSYSTEM=1` and an empty `GH_CONFIG_DIR`.) Verified: the positional prompt works
     after `--permission-mode`.
- **Also produces** `async relaunchLead({ worktree, orchestratorDir, pluginRoot, dataDir, exec?, rpcImpl?, home?, now?, nudge? }) → { tmuxSession, relaunched: boolean, crashedTwice: boolean }`
  (`worktree` is the lead's folder). CLI: `node launch-lead.mjs --relaunch [--nudge] <orchestratorDir> <leadDir>`.
  - Appends `now` to `relaunches` (a list of ISO times) in the lead's `.local.md`.
  - If two relaunches fall within the last hour, it returns `crashedTwice: true` without
    starting anything. The orchestrator skill then moves the card to blocked with the reason
    `lead crashed twice; see <host>:<leadDir>`.
  - Otherwise it starts
    `tmux new-session -d -s <tmux_session> -c <leadDir> env … claude --continue --permission-mode auto`.
  - Test: `relaunch continues the session, and refuses after two relaunches within an hour`.
- `exec(cmd, args, opts) → {stdout}` is injectable. Tests pass a recorder plus a real git in a
  temp folder, and a fake tmux.

- [ ] **Step 1: Write the failing tests** (a temp folder as HOME, a bare repo as "GitHub" via
      `url.<bare>.insteadOf` in the test only, a fake Factory and a fake tmux):
  - `creates the cache, the lead's clone, lead file, settings and exclude, and starts tmux`: assert the
    file contents and the tmux argv
  - `no key or token appears in any argv`: scan every recorded exec call for the key and token
    strings
  - `factory clone ignores global credential helpers`: a HOME `.gitconfig` with a recording
    helper is never invoked
  - `picks a free suffix`: an existing `af-csv-export` lead folder means `csv-export-2`; a label
    `conflict` from Factory means the next suffix
  - `adopting a PR registers with prNumber and checks out the PR branch`
  - `lead settings deny force-push, merge and ready, and allow the Factory host`
- [ ] **Step 2: Run:** `node --test test/launch-lead.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit:** `Plugin: launch a lead in its own worktree and tmux session`. (The
      first commit's subject; the own-clone layout came in fix round 3, `9c789ba`.)

---

### Task 7: Hooks — follow-ups check and lead stop gate

**Files:**

- Create: `plugins/agent-factory/scripts/check-follow-ups.mjs`, ported from
  `/home/ymh/nrvo/plugins/nrvo-dev/scripts/check-follow-ups.mjs`
- Create: `plugins/agent-factory/scripts/lib/repo-file.mjs`
- Create: `plugins/agent-factory/scripts/lead-stop-gate.mjs`
- Modify: `plugins/agent-factory/hooks/hooks.json` (add `PreToolUse` Bash → check-follow-ups;
  `Stop` → lead-stop-gate; timeout 10 each)
- Test: `plugins/agent-factory/test/hooks.test.mjs`

**Interfaces:**

- **Produces, in `scripts/lib/repo-file.mjs`:**
  `readRepoFile(repoRoot) → { test?, setup?, teardown?, qa?, web_paths?, reviewers?: {plan?, end?}, risky_paths?, follow_ups?, allowed_domains?, commit_style?, body } | null`,
  read from `<repoRoot>/.claude/agent-factory.md`.
- **`check-follow-ups`:**
  - The nrvo version's logic, with the nrvo remote check replaced by: active only when
    `readRepoFile(repoRoot)?.follow_ups === 'issues'`.
  - Exit 2 with the reason on stderr blocks. The same rules apply for a `## Follow-ups` section.
- **`lead-stop-gate`:**
  - Acts only when `readAgent(cwd)?.role === 'lead'` and the lead's `status` is `building` or
    `reviewing`.
  - If `git rev-list <end_reviewed or merge-base with origin/<default>>..HEAD` is non-empty, it
    blocks with
    `{"decision":"block","reason":"Commits after the end review: run the end review, or move the card to blocked with cards_move and set status: blocked."}`
    and increments `gate_blocks` in the lead file.
  - When `gate_blocks` reaches 2, it lets the stop through and sets `status: blocked`.
  - A pass resets `gate_blocks` to 0.
  - Never blocks in any other status.

- [ ] **Step 1: Write the failing tests:**
  - `follow-ups check is inactive without follow_ups: issues`
  - `follow-ups check blocks a bullet without an issue link and passes #123`
  - `stop gate ignores non-lead sessions and in_review leads`
  - `stop gate blocks commits after end_reviewed, then lets go on the second block with status blocked`
- [ ] **Step 2: Run:** `node --test test/hooks.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run again.** Expected: PASS. Run `claude plugin validate`. Expected: clean.
- [ ] **Step 5: Commit:** `Plugin: follow-up check and lead stop gate hooks`.

---

### Task 8: Skills, agents, references, status and stop scripts

**Files:**

- Create: `plugins/agent-factory/skills/orchestrate/SKILL.md`, `skills/lead/SKILL.md`,
  `skills/status/SKILL.md`, `skills/stop/SKILL.md`
- Create: `plugins/agent-factory/agents/plan-reviewer.md`, `agents/code-reviewer.md`
- Create: `plugins/agent-factory/references/feature-report.md` (from nrvo-dev, with nrvo-only
  lines such as `stack:` fixtures made generic), `references/repo-file.md` (the spec's repo-file
  section, as documentation)
- Create: `plugins/agent-factory/scripts/status.mjs`, `scripts/stop.mjs`
- Create: `plugins/agent-factory/evals/` with five cases, in nrvo-dev's layout (`prompt.md` with
  `max_turns`, `allowed_tools`, `tags`, plus `graders/*.md`):
  - `orchestrate-should-start`
  - `orchestrate-shouldnt-plain-question`
  - `lead-should-run-when-prompted`
  - `status-should-list`
  - `lead-blocks-instead-of-waiting` (behaviour: given a denied command, it calls `cards_move`
    to blocked)
- Test: `plugins/agent-factory/test/status-stop.test.mjs`

**Interfaces:**

- Consumes everything above. The MCP tool names are the Factory op names with `_`
  (`cards_claim`, `inbox_wait`, …).
- **`status.mjs <orchestratorDir> <dataDir>`:** prints one line per lead in `leads.json`:
  `<feature>  <lane>  tmux:<alive|gone>  seen:<age>  <leadDir>`. It uses `cards.get` and
  `tmux has-session`.
- **`stop.mjs <orchestratorDir>`:** for each lead, sets `status: stopping` in its `.local.md`,
  then sends `C-c` and `"Stop now: commit your work and follow the stop steps in /agent-factory:lead."`
  plus Enter through `tmux send-keys`. Prints how many leads were stopped.
- **Skills** (frontmatter `name` and `description`, written so the trigger evals pass; the body
  follows the spec section of the same name):
  - **`orchestrate`:** the prerequisite check, team pick, registration reuse (heartbeat first),
    `max_leads`, the new_request handling (claim → feature name → launcher → ack), the other
    message kinds, and reconcile.
    - Never `gh`, never `git push`.
    - It runs the launcher with
      `node "${CLAUDE_PLUGIN_ROOT}/scripts/launch-lead.mjs" <dir> <cardId> <feature>`.
  - **`lead`:** the rules, steps 1–9 and the after-In-review handling from the spec.
    - It uses `gh-factory`, never `gh`.
    - The plan-first rule: the `plan-first` label or the repo file's `risky_paths`, plus the
      spec's default list.
    - The stop steps follow the spec's "Calls made after the builder check" item 3.
    - Feature report format: `references/feature-report.md`.
  - **`status` / `stop`:** run the scripts and summarise.
- **Agents:**
  - `plan-reviewer` reviews a plan against the repo's `CLAUDE.md`/`ARCHITECTURE.md` rules and the
    repo file. Read-only tools.
  - `code-reviewer` reviews `BASE...HEAD` against the same rules, plus tests and docs.
    Read-only tools.
  - Both are adapted from `/home/ymh/nrvo/plugins/nrvo-dev/agents/architecture-reviewer.md`
    without the nrvo rules.
  - Output format: `must-fix` / `judgment` findings with `file:line`, as nrvo-dev's reviewers
    use, so the feature report's sections still apply.

- [ ] **Step 1: Write the failing tests:**
  - `status lists each lead with lane and tmux state`
  - `stop marks each lead stopping and sends the stop keys`
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement** the scripts, then write the skills, agents, references and evals.
- [ ] **Step 4: Run:**
  - `node --test` (all). Expected: PASS.
  - `claude plugin validate plugins/agent-factory`. Expected: clean.
  - `claude plugin eval plugins/agent-factory`, if available. Report the trigger results;
    failures here are fixed by editing skill descriptions.
- [ ] **Step 5: Commit:** `Plugin: orchestrator and lead skills, reviewers, status and stop`.

---

### Task 9: README, smoke test against a dev Factory

**Files:**

- Create: `README.md` (repo root: what the marketplace is), `plugins/agent-factory/README.md`
  (install, userConfig, prerequisites including `bubblewrap socat` on Linux, the repo file,
  how to start, limits)
- Create: `plugins/agent-factory/CLAUDE.md` (working notes for agents changing the plugin)
- Create: `docs/smoke-test.md` (the manual end-to-end test from the spec, step by step)

- [ ] **Step 1: Write the docs.**
- [ ] **Step 2: Smoke-run what can run locally,** and record the results in `docs/smoke-test.md`:
  1. Start the dev Factory from the nrvo worktree (`compose.factory.yaml`, migrate, seed, server
     on 8791). Create a personal access token through the dev login.
  2. In a scratch folder: `claude --plugin-dir plugins/agent-factory` with the options set.
     Run `/agent-factory:orchestrate` and check that it registers.
  3. Insert a pending `new_request` message for the orchestrator (SQL or the seed). Check that
     the idle session wakes through the monitor and claims the card.
  4. The launcher's run against the seed's fake repo is expected to stop at clone. Record how
     far it got.
  5. The full GitHub path (draft PR, comment, merge) needs a dev GitHub App. Leave it as the
     documented manual test.
  6. Stop everything you started.
- [ ] **Step 3: Commit:** `Plugin: docs and smoke test notes`.
