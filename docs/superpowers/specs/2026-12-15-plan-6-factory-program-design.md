# Plan 6: the factory as a program, not a Claude session — design

Date: 2026-12-15. Parent: `docs/superpowers/specs/2026-12-14-nrvo-on-open-compute-design.md`
("Agents", build order step 8). Follows Plan 5 (PR #652), which moved the agent-factory plugin into
`packages/skills/factory`.

## Intent

Today the factory's orchestrator is a Claude Code session the person leaves running with
`/agent-factory:orchestrate`; a monitor wakes it on Factory inbox events, and it follows the
orchestrate skill: claim the card, name the feature, run the launcher, ack, reconcile. Almost none
of that needs a model, yet it keeps a Claude session alive on the person's subscription and its
behaviour depends on a model following a 300-line skill.

Plan 6 replaces that session with a plain Node program the person runs in a terminal. It does the
orchestrate skill's work in tested code and starts a Claude Code session only for each lead.
Leads, reviewers, the lead skill, the security invariants and the clone and tmux layout stay as
they are. This finishes moving agent-factory into Nrvo (the owner's reason for Plans 5 and 6).

## Goals

- `npm run factory -- start [--team <id>]` in a Nrvo checkout (or `node <plugin>/scripts/factory.mjs
  start` anywhere) runs the orchestrator until Ctrl-C.
- Same behaviour as the orchestrate skill for every message kind and the reconcile, decided by
  code: `new_request`, `mention`, `closed`, anything else; relaunch crashed leads, stranded
  `starting` cards, waiting requests up to `max_leads`, `stopped_at`.
- One line printed per thing that happens (claimed, lead started, relaunched, blocked, mention,
  can't reach Factory), so the terminal is the log.
- `status` and `stop` subcommands (the existing `status.mjs` and `stop.mjs`); the `status` and `stop`
  skills keep working.
- No model turns while idle; no Claude session for the orchestrator.

## Non-goals

- Changing leads, the lead skill, the reviewers, the launcher's isolation, or Factory's Worker.
- A daemon manager (systemd, launchd). The person runs it in a terminal or tmux; the README shows
  a tmux one-liner.
- Publishing to npm.
- The parent spec's separate `@nrvo/factory-runner` package and TypeScript agent registry
  (see Approaches).

## Anti-goals

- The program must never put the orchestrator key or the Factory token on a command line, in a
  log line or in an error (invariant 1 and 9 of `packages/skills/factory/CLAUDE.md`).
- GitHub text (card titles, message bodies, urls) is printed only after removing control
  characters, so a title can't drive the terminal (escape sequences).
- It never runs `gh`, never pushes, never touches a lead's folder or the cache except through the
  launcher, status and stop, exactly as the skill's rules say.

## Approaches

1. **A program in the agent-factory plugin (chosen).** `packages/skills/factory/scripts/factory.mjs`
   plus small modules in `scripts/lib/`, reusing `launch-lead.mjs`, `orchestrator-register.mjs`,
   `status.mjs`, `stop.mjs`, `lib/rpc.mjs` and `lib/reconcile-check.mjs` directly. The launcher
   passes the plugin root into each lead's git credential helper path, so the program must run from
   a plugin tree; living in the plugin keeps that true wherever it runs.
2. **A separate `@nrvo/factory-runner` package, as the parent spec drew it.** It would import the
   plugin's scripts across packages or duplicate them, and its agent registry would be a second
   copy of the agent definitions Plan 5 just made single. Rejected.
3. **Keep the orchestrator session, move scripts into a package.** No behaviour change; rejected by
   the owner.

## Design

### Running it

- `factory.mjs start [--team <teamId>] [--dir <folder>] [--trust-clones yes|no]`. The
  orchestrator folder (`ORC`) is `--dir`, else the folder the person typed the command in
  (`INIT_CWD`, which `npm run` sets, then the current folder); its state file is
  `ORC/.claude/agent-factory.local.md` as today, so `status`, `stop` and leads find it unchanged,
  and someone who ran the skill-based factory keeps their registration, `trust_clones` and leads by
  starting in that same folder. The program prints `ORC` first. _(Builder check; my call.)_
- `factory.mjs status [--prune]` and `factory.mjs stop` run the existing scripts on `ORC`.
- `factory.mjs login` asks for (or reads from the environment) the Factory URL and token again,
  checks them with `me.get` and replaces `DATA/credentials.json`: the way to change a revoked or
  rotated token. _(Builder check; my call.)_
- Root `package.json` gets `"factory": "node plugins/agent-factory/scripts/factory.mjs"`.

### Credentials and data folder

- The program's data folder (`DATA`) is `~/.agent-factory/runner/` (0700), holding
  `credentials.json` (0600, `{ factoryUrl, token }`, the format `loadCredentials` reads), the
  launcher's `gh-empty/` and `leads/`. Leads' credential helpers point at it, as they point at the
  plugin's data folder today.
- First run without credentials: read `FACTORY_URL` and `FACTORY_TOKEN` from the environment, or
  ask on the terminal (the token without echo). Check them with `me.get`, then save. Never print
  the token. Not a TTY and nothing in the environment: exit 2 with what to set.
- Lead sessions still load the installed plugin (`agent-factory@nrvo`) for the lead skill, hooks,
  monitor and Factory MCP, so the plugin's `factory_url` and `factory_token` options stay required.

### Start-up (the skill's setup steps, in code)

1. Prerequisites: `tmux`, `git`, `gh`, `node` ≥ 22.21 in the 22 line or ≥ 24.5; on Linux `bwrap`,
   `socat` and `bwrap --ro-bind / / true`. Report all missing at once with install hints; exit 2.
2. State: a `role: lead` state in `ORC` → exit 2 ("this folder is a lead's").
3. Team: `--team`, else the saved `team_id` if `teams.list` still has it, else the only team, else
   list the teams and ask (TTY) or exit 2 asking for `--team`.
4. Register with `registerOrchestrator` (reuse when the heartbeat answers; a new registration
   retires the team's other orchestrator: print that). When `ORC` has no registration yet, say so
   with the folder before registering, and on a TTY ask to confirm, so starting in the wrong folder
   doesn't silently retire a running factory.
5. `trust_clones`: `--trust-clones`, else the saved answer, else ask once (TTY, yes/no, no default)
   and save; not a TTY: exit 2 asking for the flag.
6. Keep the state file out of git (the skill's step 6).
7. Clear `stopped_at` (starting resumes a stopped factory, as running the skill did).
8. Reconcile once, print the status lines, then loop.

### The loop

- `inbox.wait` with `waitSec: 55` as the orchestrator (also its heartbeat); handle every returned
  message, then `inbox.ack` each. A message left unacked comes back, so an error handling one is
  printed and the message is acked only when handled or deliberately skipped.
- Message handling is the skill's "Messages" section, as code: stopped → ack, leave; `[fork]` body →
  print url, ack; full (`tmux:alive` leads at `max_leads`) → ack, leave; claim (`conflict` → ack,
  skip); name the feature (below); launch; on launcher failure with "(the card is now blocked)"
  print it, otherwise move the card to blocked with `launch failed: <message>`; ack.
  `mention` → print what and where, ack. `closed` → ack. Other kinds → print kind and url, ack.
- Reconcile at start, every 30 minutes, and whenever `reconcileNeeded` reports work (checked each
  loop turn, at most once a minute): status `--prune` (print `kept …` lines once), stop if
  `stopped_at`, relaunch `lead:active`+`tmux:gone` leads (two crashes in an hour → block the card
  unless already blocked), stranded `starting` cards older than 10 minutes with no lead (re-claim
  when not ours), then waiting `requested` cards oldest first while below `max_leads`.
- Feature name from the card title: lowercase; each run of characters outside `[a-z0-9]` becomes
  one `-`; trim `-`; cut to 41 characters at the last `-` within the limit when there is one, else
  hard-cut, and trim again; if empty, `card-` plus the card id's last 6 characters lowercased. The
  launcher adds `-2`, `-3`… on a clash.
- Errors (Factory's codes, as `inbox-monitor.mjs` reads them): `not_found` from `inbox.wait` or
  `orchestrator.heartbeat` → the registration was replaced or retired: print it and exit 3
  (`not_found` from other calls, such as `cards.move` on a held card, is handled per call).
  `unauthenticated` → the saved token is wrong or revoked: print "run `factory.mjs login`" and exit
  4 (new leads' credential helpers read the same file). Network or `unavailable` → back off 5 s
  doubling to 60 s, print a line after 3 failures and when it recovers. _(Builder check; my call.)_
- A launch can take minutes: the program keeps heartbeating while it runs, and starts the
  launcher's child processes so that Ctrl-C reaches only the program.
- Ctrl-C (SIGINT/SIGTERM): finish the current message, exit 0. Leads keep running in tmux.

### The plugin

- `orchestrate` skill: replaced by a short skill that tells the person the command to run in a
  terminal (with `${CLAUDE_PLUGIN_ROOT}` filled in) and that the orchestrator no longer runs in a
  Claude session. Its trigger evals change to match.
- `inbox-monitor.mjs`: the orchestrator branch is removed; it serves leads only (so a person's
  Claude session in `ORC` doesn't consume the orchestrator's inbox).
- `orc-call.mjs`, `orchestrator-state.mjs`: kept for the status skill and people; unchanged.
- README, `factory/CLAUDE.md`, `workers/factory/README.md`, the parent spec's status line:
  how to run the program; agent-factory 0.2.0 (the orchestrate skill's behaviour changes).

## Tests

`node --test` next to the existing ones, with `test/fake-factory.mjs` and an injected exec for tmux
and the launcher: feature naming cases; each message kind; full, stopped and conflict paths;
launch failure with and without a blocked card; reconcile relaunch, crashed-twice, stranded and
waiting cards; replaced registration exits 3; backoff; no key or token in any printed line or
argv; control characters stripped from printed titles; first-run credentials from the environment.

## Left to the builder

- Module split inside `scripts/lib/`, exact printed wording, and how the loop is made testable
  (injected clock, rpc and exec, as the existing scripts do).
- Whether to archive `nrvo-ai/agent-factory` afterwards: ask the owner.
