# Plan 6: the factory orchestrator as a program — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the orchestrator Claude session with `factory.mjs`, a Node program in the
agent-factory plugin that registers, waits on Factory's inbox, claims cards and starts one lead per
card, doing the orchestrate skill's work in tested code.

**Architecture:** Pure decision code in `scripts/lib/orchestrator-*.mjs` (feature names, message
handling, reconcile) takes injected `rpc`, `launch`, `relaunch`, `status` and `print` functions;
`scripts/lib/orchestrator-loop.mjs` runs the inbox loop with an injected clock and sleep;
`scripts/factory.mjs` is the CLI (`start`, `status`, `stop`, `login`) that wires the real
launcher, status and stop scripts in. The plugin's orchestrate skill becomes a pointer to the
command, and the inbox monitor serves leads only.

**Tech Stack:** Node ≥ 22.21 / 24.5 ESM `.mjs`, Node built-ins only, `node --test`, the existing
`test/fake-factory.mjs`; source in `packages/skills/factory/`, generated to `plugins/agent-factory/`
by `npm run build -w @nrvo/skills`.

**Spec:** `docs/superpowers/specs/2026-12-15-plan-6-factory-program-design.md`

## Global Constraints

- Edit only `packages/skills/factory/` (and docs, root `package.json`); run
  `npm run build -w @nrvo/skills` and commit source and `plugins/` together.
- No dependencies, no `package.json` in the plugin, Node built-ins only.
- The orchestrator key and the Factory token never appear in argv, printed lines, errors or files
  other than the state file and `DATA/credentials.json` (0600) — `packages/skills/factory/CLAUDE.md`
  invariants 1 and 9.
- GitHub text is printed only through `clean()` (control characters removed).
- `DATA` = `~/.agent-factory/runner` (0700). Exit codes: 0 normal stop, 1 unexpected error, 2 usage
  or setup problem, 3 registration replaced or retired, 4 token rejected.
- agent-factory version `0.2.0`.
- Tests: `npm test -w @nrvo/skills` (runs on the generated copy); one test file at a time with
  `node --test plugins/agent-factory/test/<file>` after a build.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A message whose handling throws must not be acked and must not stop the loop: it comes back on
   the next `inbox.wait` (test `a message that fails is not acked and the loop goes on`).
2. Starting in a folder with no registration retires the team's running orchestrator; the program
   must say so with the folder and, on a TTY, ask first (test in Task 5).
3. A card title with escape sequences or newlines printed raw could drive the terminal or forge a
   log line (test `clean removes control characters`, used for every printed GitHub string).
4. Ctrl-C during a launch must not leave a half-made clone from a killed git: children run in
   their own process group and the program stops after the current message (Task 4 test).
5. `not_found` from `cards.move` (a held card) must not be read as "replaced" — only `inbox.wait`
   and `orchestrator.heartbeat` `not_found` exit 3 (Task 4 test).

---

### Task 1: Feature names and safe printing

**Files:**

- Create: `packages/skills/factory/scripts/lib/orchestrator-text.mjs`
- Test: `packages/skills/factory/test/orchestrator-text.test.mjs`

**Interfaces:**

- Produces: `featureName(title: string, cardId: string): string` and `clean(text: unknown): string`.

- [ ] **Step 1: Write the failing tests**
  - `featureName` cases: `'Add login page!'` → `'add-login-page'`; `'  --Fix   the BUG--  '` →
    `'fix-the-bug'`; `'Ünïcode only ✨'` → `'n-code-only'`; a 60-char title of words cuts at the
    last `-` within 41 and has no trailing `-`; a 50-char single word hard-cuts to 41; `'!!!'` with
    card id `'card_AbCdEf123456'` → `'card-123456'`; every result matches
    `/^[a-z0-9][a-z0-9-]{0,40}$/`.
  - `clean removes control characters`: `'a\x1b[31mb\nc\rd\u0007e\u009bf'` → `'a[31mb c def'`
    (C0, DEL and C1 characters each become nothing, except `\n`, `\r`, `\t` which become a space);
    non-strings → `String(x)` cleaned; output at most 300 characters (cut with `…`).
- [ ] **Step 2: Run** `npm run build -w @nrvo/skills && node --test plugins/agent-factory/test/orchestrator-text.test.mjs`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** both functions.
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `agent-factory: feature names and safe printing for the factory program`.

### Task 2: Credentials for the program

**Files:**

- Create: `packages/skills/factory/scripts/lib/runner-credentials.mjs`
- Test: `packages/skills/factory/test/runner-credentials.test.mjs`

**Interfaces:**

- Consumes: `loadCredentials(dataDir)` (`lib/agent.mjs`), `rpc`, `writeAtomic` (`lib/settings.mjs`).
- Produces:
  - `RUNNER_DATA = '~/.agent-factory/runner'`; `runnerDataDir(home): string` (absolute).
  - `async ensureCredentials({ dataDir, env, ask, rpcImpl, force = false }): { factoryUrl, token }`
    — returns saved credentials unless `force`; otherwise takes `env.FACTORY_URL`/`env.FACTORY_TOKEN`,
    else `ask(question, { secret })` (null when not a TTY → throws `SetupError` with what to set);
    checks with `rpcImpl(creds, 'me.get')`; on success writes `dataDir/credentials.json` 0600 (dir
    0700) and returns them.
  - `class SetupError extends Error` (exit 2 in the CLI).

- [ ] **Step 1: Write the failing tests**
  - `saved credentials are used as they are` (no `me.get` call).
  - `first run takes FACTORY_URL and FACTORY_TOKEN from the environment, checks them and saves 0600`
    (file mode `0o600`, dir `0o700`, URL trailing `/` removed).
  - `first run asks when the environment has none` — `ask` called twice, second with `{ secret: true }`.
  - `without a terminal or environment it throws a SetupError naming FACTORY_URL and FACTORY_TOKEN`.
  - `a token Factory refuses is not saved` — `me.get` throws `unauthenticated` → throws, no file.
  - `force replaces saved credentials` (the `login` path).
  - `the token never appears in an error message` — refused token `'tok-secret'`: `!e.message.includes('tok-secret')`.
- [ ] **Step 2: Run** the test file. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `agent-factory: the factory program's own Factory credentials`.

### Task 3: Messages and reconcile as code

**Files:**

- Create: `packages/skills/factory/scripts/lib/orchestrator-work.mjs`
- Test: `packages/skills/factory/test/orchestrator-work.test.mjs`

**Interfaces:**

- Consumes: Task 1; `FactoryError`.
- Produces: a context object `ctx` = `{ orc() -> state fields (re-read each call), call(op, input)
  (orchestrator-keyed rpc: adds { orchestratorId, key } / agent), personRpc(op, input), launch(cardId,
  feature) -> { leadId, label, worktree, tmuxSession }, relaunch(leadDir) -> relaunch result,
  status({ prune }) -> { lines, pruned }, print(line), now() }`, and:
  - `async handleMessage(ctx, msg): void` — the design's message rules. Throws only on an
    unexpected error (then the caller doesn't ack).
  - `async startCard(ctx, card): 'launched'|'blocked'|'skipped'` — claim (unless already claimed by
    us), name, launch, and on a launcher error move to blocked unless its message ends
    `(the card is now blocked)`.
  - `async reconcile(ctx): void` — the design's reconcile, in order.
  - `runningLeads(lines): number` — count of status lines with `tmux:alive`.

- [ ] **Step 1: Write the failing tests** with a fake `ctx` recording calls and printed lines:
  - `new_request claims, names, launches and prints the tmux session`.
  - `new_request when stopped leaves the card` (no claim).
  - `new_request for a fork prints the url and claims nothing` (body starts `[fork]`).
  - `new_request at max_leads leaves the card` (status has 3 `tmux:alive` lines, `max_leads: 3`).
  - `a claim conflict skips the card`.
  - `a launcher error that blocked the card is only printed`; `any other launcher error moves the
    card to blocked with "launch failed: <message>"`.
  - `mention prints what and where; closed does nothing; an unknown kind prints kind and url`.
  - `printed card titles are cleaned` (title with `\x1b`).
  - `reconcile prunes and prints kept lines`; `stops after pruning when stopped_at is set`;
    `relaunches active leads whose tmux is gone, never parked or retired ones`;
    `crashed twice blocks the card unless it is already blocked`;
    `a stranded starting card is re-claimed when another orchestrator holds it, then launched`;
    `waiting requested cards start oldest first, up to max_leads`.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement.** The status line format is
      `<feature>  <lane>  lead:<state>  tmux:<alive|gone>  seen:<age>  <leadDir>` (split on two or more
      spaces); `cards.list { teamId, lanes }` and `cards.get` go through `personRpc`; `cards.claim`
      and `cards.move` through `call`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `agent-factory: the orchestrator's messages and reconcile, as code`.

### Task 4: The inbox loop

**Files:**

- Create: `packages/skills/factory/scripts/lib/orchestrator-loop.mjs`
- Test: `packages/skills/factory/test/orchestrator-loop.test.mjs`

**Interfaces:**

- Consumes: Task 3 (`handleMessage`, `reconcile`), `reconcileNeeded` (`lib/reconcile-check.mjs`).
- Produces: `async runLoop({ ctx, signal, sleep, now, needsReconcile }): number` — the exit code.
  Each turn: `ctx.call('inbox.wait', { waitSec: 55 })`, then `handleMessage` and
  `ctx.call('inbox.ack', { messageId })` per message (no ack if it threw: print and go on);
  reconcile at start, every 30 min, and when `needsReconcile()` (asked at most once a minute)
  returns a reason; a heartbeat (`orchestrator.heartbeat`) every 60 s while a turn runs longer.
  `not_found` from `inbox.wait`/`orchestrator.heartbeat` → print replaced, return 3;
  `unauthenticated` → print "run factory.mjs login", return 4; `unavailable`/network → back off
  5 s doubling to 60 s, print after 3 failures and once on recovery. `signal` aborted → finish the
  current message, return 0.

- [ ] **Step 1: Write the failing tests** (fake `ctx`, fake clock and `sleep`):
  - `handles and acks every message a wait returns`.
  - `a message that fails is not acked and the loop goes on`.
  - `reconciles at start, every 30 minutes and when asked`.
  - `not_found from inbox.wait exits 3`; `not_found from cards.move while handling does not`.
  - `unauthenticated exits 4 and says to run login`.
  - `backs off and reports Factory unreachable after 3 failures, then recovery once`.
  - `an abort finishes the current message and exits 0`.
  - `sends a heartbeat while a long launch runs`.
  - `no printed line contains the key or the token`.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `agent-factory: the factory program's inbox loop`.

### Task 5: The `factory.mjs` command

**Files:**

- Create: `packages/skills/factory/scripts/factory.mjs` (mode 0755, `#!/usr/bin/env node`)
- Modify: root `package.json` (`"factory": "node plugins/agent-factory/scripts/factory.mjs"`)
- Test: `packages/skills/factory/test/factory-cli.test.mjs`

**Interfaces:**

- Consumes: Tasks 1–4, `registerOrchestrator`, `launchLead`, `relaunchLead`, `leadStatus`,
  `stopLeads`, `reconcileNeeded`.
- Produces: `async main(argv, { env, cwd, home, stdin, stdout, stderr, rpcImpl, exec, isTTY })`
  returning the exit code; `start [--team] [--dir] [--trust-clones yes|no]`, `status [--prune]`,
  `stop`, `login`. `ORC` = `--dir` ?? `env.INIT_CWD` ?? `cwd`, printed first. `pluginRoot` = the
  folder above `scripts/`. The launcher's `exec` runs children with `detached: true` (own process
  group).

- [ ] **Step 1: Write the failing tests** (fake Factory, temp HOME and ORC, fake exec for
      `command -v`, tmux and the launcher):
  - `start reports every missing prerequisite at once and exits 2`.
  - `start refuses a lead's folder`.
  - `start picks the only team, registers and prints the folder`.
  - `start with several teams and no terminal asks for --team (exit 2)`.
  - `start in a folder with no registration warns that it retires the team's orchestrator and, on a
    terminal, asks first` (answer `n` → exit 2, nothing registered).
  - `start saves --trust-clones, and without it and a terminal exits 2`.
  - `start keeps the state file out of git` (ORC is a git repo → `info/exclude` has the two lines).
  - `start clears stopped_at`.
  - `ORC comes from INIT_CWD when npm runs it`.
  - `status and stop run on ORC`; `login replaces the credentials`.
  - `no argv passed to exec contains the key or the token`.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement**, ending with `if (import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main(process.argv.slice(2), …))`, SIGINT/SIGTERM wired to the loop's abort signal.
- [ ] **Step 4: Run** the file, then `npm test -w @nrvo/skills`. Expected: PASS.
- [ ] **Step 5: Run** by hand against nothing: `npm run factory -- start --team x` with
      `FACTORY_URL=http://127.0.0.1:9 FACTORY_TOKEN=x` in a temp folder. Expected: a clear "cannot reach
      Factory" setup error, exit 2, the token not printed.
- [ ] **Step 6: Commit** `agent-factory: factory.mjs runs the orchestrator as a program`.

### Task 6: The plugin, the monitor and the docs

**Files:**

- Modify: `packages/skills/factory/scripts/inbox-monitor.mjs` and `test/inbox-monitor.test.mjs`
  (leads only), `skills/orchestrate/SKILL.md` (pointer), `evals/orchestrate-*`,
  `skills/status/SKILL.md` and `skills/stop/SKILL.md` (no "/agent-factory:orchestrate" resume
  wording), `.claude-plugin/plugin.json` (`0.2.0`), `README.md`, `CLAUDE.md` (layout, invariant 9
  wording: the program, not the skill), `workers/factory/README.md` ("Agents"),
  `docs/superpowers/specs/2026-12-14-nrvo-on-open-compute-design.md` (status line), the plan-5
  docs nothing.

- [ ] **Step 1: Write the failing test** `the monitor ignores an orchestrator's state file` in
      `inbox-monitor.test.mjs` (ORC with `role: orchestrator` → no `inbox.wait` call, no line); update
      the orchestrator-path tests it replaces.
- [ ] **Step 2: Run** it. Expected: FAIL.
- [ ] **Step 3: Implement** the monitor change; rewrite the orchestrate skill (description: starts
      or explains starting the factory program; body: the command with `${CLAUDE_PLUGIN_ROOT}` filled
      in, `npm run factory -- start` in a Nrvo checkout, run it in the folder of an existing factory to
      keep it, a tmux one-liner); update its two evals' prompts if their expectations change; docs.
- [ ] **Step 4: Run** `npm run build -w @nrvo/skills`, `npm test -w @nrvo/skills`,
      `npm run check -w @nrvo/skills`, `npm run lint`, `node plugins/nrvo-dev/scripts/check-refs.mjs`,
      `claude plugin validate --strict plugins/agent-factory`. Expected: all pass.
- [ ] **Step 5: Commit** `agent-factory 0.2.0: the orchestrator is a program; docs`.

## Final checks

- `npm test -w @nrvo/skills`, `npm run check -w @nrvo/skills`, `npm run lint`, `npm run typecheck`,
  `node plugins/nrvo-dev/scripts/check-refs.mjs`, `claude plugin validate --strict .` and each
  plugin: all pass.
- `stat -c '%a' plugins/agent-factory/scripts/factory.mjs` → `755`.
- `npm run factory -- status` in a temp folder prints `No leads.` and exits 0.
