# agent-factory

A Claude Code plugin that turns sessions on one machine into the workers of an agent factory. You
start one long-running program, the **orchestrator** (`factory.mjs`). It takes cards from the
Factory board (the board service in
[nrvo-ai/nrvo](https://github.com/nrvo-ai/nrvo), `workers/factory`) and starts one **lead**
per card: its own `claude` process in tmux, in its own clone of the repo. A lead opens a draft
pull request, plans, builds, tests, reviews its own work, publishes a report, and then answers
comments, reviews, CI failures and conflicts until a person merges the PR. It acts on GitHub as
the Factory GitHub App's bot, never as you.

Idle leads cost nothing: a plugin monitor long-polls Factory and wakes a lead's session only when
there is something for it. The orchestrator spends no model turns at all.

The design is in [the spec](https://github.com/nrvo-ai/nrvo/blob/main/docs/superpowers/specs/2026-12-13-agent-factory-plugin-design.md)
(see its "Changes during the build" section) and [the plan](https://github.com/nrvo-ai/nrvo/blob/main/docs/superpowers/plans/2026-12-13-agent-factory-plugin.md).

## Requirements

- **Claude Code 2.1.346 or later.** Plugin monitors were checked on that version.
- **Node.js 22.21 or later in the 22 line, or 24.5 or later**, **tmux**, **git** and **gh** on your
  PATH. The leads' credential helper and `gh-factory` run Node with `--use-env-proxy`, so their
  calls to Factory go through the sandbox's proxy; older Node versions don't have that option.
  They run Node without `NO_PROXY`, so a Factory on `localhost` or a private network, which the
  sandbox's `NO_PROXY` lists, is still reached through the proxy. `gh` itself keeps `NO_PROXY`,
  except on macOS, where the kernel splits the helper's first line so `env` can't carry the value:
  there `gh` runs without `NO_PROXY`, which matters only for a `gh` host on such a network.
- **On Linux, `bubblewrap` and `socat`** for the leads' sandbox
  (`sudo apt install bubblewrap socat`, or `sudo dnf install bubblewrap socat`). macOS needs
  nothing extra. Check that bubblewrap may run: `bwrap --ro-bind / / true` must print nothing and
  succeed. On Ubuntu 24.04 and later, AppArmor blocks unprivileged user namespaces by default, and
  it fails with `setting up uid map: Permission denied`; allow it for `bwrap` with an AppArmor
  profile (Ubuntu's documentation on restricted unprivileged user namespaces shows how), or the
  leads' sandbox can't start.
- **A Factory account** and a **personal access token** from it (Factory's account screen, or the
  `tokens.create` op).
- **The Factory GitHub App installed** on the repos the factory works on, and claimed by your
  Factory team. To register one, see [Set up a Factory GitHub App](#set-up-a-factory-github-app). The App needs **Organization permission Members: read**: Factory checks it when
  you claim an install on an organization account.
- **A ruleset protecting every repo the factory works on (required).** Add a branch ruleset that
  targets the default branch (Settings → Rules → Rulesets, or one for the organization) and turns
  on **Require a pull request before merging** with at least one required approval and **Require
  approval of the most recent reviewable push** (dismissing stale approvals alone isn't enough:
  the App could push and then approve its own push). Don't put the Factory App on its bypass list. Classic branch
  protection rules don't count: Factory reads rulesets only, and refuses a lead's GitHub token for
  a repo without such a ruleset. Setup on the Factory board shows each repo as protected,
  unprotected (with the reason) or unknown. A lead's pull request is opened by the App, so its
  approval has to come from a person. The App's
  token is able to merge, and a lead can call GitHub's API directly, so the plugin's own refusals
  (deny rules, the `gh-factory` wrapper) are only a second line. Branch protection is the real
  guarantee that no agent merges.

Linux and macOS only. Windows is not supported.

## Set up a Factory GitHub App

Factory acts on GitHub as a GitHub App. To register one, for a dev Factory or your own, run
`/agent-factory:create-github-app` in Claude Code. It asks for a webhook relay
([smee.io](https://smee.io) for a dev Factory), the App's name and owner, and where the env file
goes (default: your Factory checkout's `.env.factory`, which must be git-ignored). Then it serves
a "Continue to GitHub" page on `127.0.0.1:8799`; you click it, and then **Create GitHub App** on
GitHub. The App gets the permissions and events Factory needs, including Members: read.

The script writes the App's private key (default `~/.factory/<slug>.pem`) and the `GITHUB_*`
lines of the env file, both mode 0600, and prints only the App's id, slug and URL. It then checks
the App's permissions and events against what Factory needs, and can create a public scratch repo
with `main` protected for smoke tests. Install the App from Factory's Setup page afterwards.

Only a person runs it. A lead that needs a test App or a smoke repo blocks its card and asks.

## Install

In Claude Code:

```
/plugin marketplace add nrvo-ai/nrvo
/plugin install agent-factory@nrvo
```

The plugin used to come from its own marketplace, `nrvo-ai/agent-factory`. If you installed it
from there, remove that copy first, so two copies don't both run their hooks:

```
/plugin uninstall agent-factory@agent-factory
/plugin marketplace remove agent-factory
```

Claude Code asks for the plugin's two options. You can change them later in `/plugin`:

| Option          | What to enter                                                                    |
| --------------- | -------------------------------------------------------------------------------- |
| `factory_url`   | Your Factory's base URL, with no trailing slash, e.g. `https://factory.example`. |
| `factory_token` | Your Factory personal access token. It's stored as a sensitive value.            |

When a session starts, a hook copies the two options to `credentials.json` (mode 0600) in the
plugin's data folder, because the plugin's scripts and monitor can't read options directly. The
model never sees the token.

## Run the factory

The orchestrator is a program, `scripts/factory.mjs` in the plugin, not a Claude session: it
spends no model turns. Pick a folder for it. It doesn't need to be a repo; the factory never works
in it. In a terminal (outside any sandbox: it starts tmux sessions and runs git), run:

```
cd <folder> && node <plugin folder>/scripts/factory.mjs start
```

`/agent-factory:orchestrate` in any Claude session prints this command with the plugin's folder
filled in. From a Nrvo checkout, `npm run factory -- start --dir <folder>` does the same. To keep
it running after the terminal closes, start it in tmux:
`tmux new -d -s factory -c <folder> 'node <plugin folder>/scripts/factory.mjs start'`.

It prints the folder it runs in, checks the requirements and lists everything missing with the
install command. The first time, it asks for the Factory URL and a Factory personal access token
(or reads `FACTORY_URL` and `FACTORY_TOKEN`), checks them and saves them in
`~/.agent-factory/runner/credentials.json` (mode 0600); `factory.mjs login` replaces them. The
plugin's own `factory_url` and `factory_token` options are still needed: the lead sessions use
them. Then it picks your Factory team (`--team <teamId>`, or it asks if you have several) and
registers as the team's orchestrator. Registering retires any other orchestrator of that team,
so in a folder with no registration it warns and asks first. It saves its state in
`.claude/agent-factory.local.md` (mode 0600, kept out of git), and the key is never printed. Then
it starts leads for any cards already waiting. Switching this folder to another team registers
there; the old team's registration stays until someone registers as its orchestrator again.

**The trust question.** The first time, it asks once:

> Let the factory mark its own clones as trusted?

Each lead runs in a new folder, and Claude Code stops at its "do you trust this folder?" dialog in
any new folder. Nobody watches a lead's tmux session, so something has to answer it.

- **Yes:** the launcher marks each new lead folder as trusted in Claude Code's config
  (`~/.claude.json`, or `$CLAUDE_CONFIG_DIR`). It does this only for folders inside the factory's
  clones folder, and changes nothing else in that file.
- **No:** nothing is trusted for you. **Every new lead folder must then be trusted by hand.** Each
  new lead blocks its card with ``trust needed: run `claude` once in <folder>, accept, then
  /exit``. Do exactly that. Within 30 minutes the orchestrator notices the folder is trusted and
  starts the lead, which moves its card out of blocked. This happens for every lead, because every
  lead gets a new folder. Your own `claude` in a lead folder never acts as the lead: only the
  launcher's session does.

The answer is saved as `trust_clones` in the state file. To change it, edit that line.

**Waiting.** After that the program waits on Factory's inbox. When someone writes `@agent` on an
issue in a repo with the App, or creates a card on the board, Factory queues a `new_request`; the
program claims the card, picks a feature name from the title and starts a lead. Up to `max_leads`
leads run at once (default 3; edit `max_leads` in the state file). It reconciles at start, every
30 minutes, and whenever a cheap check finds a lead whose session died, a waiting request with a
free slot or a card stranded mid-launch: it relaunches the lead, takes the request or launches the
stranded card, and removes the folders of merged leads and of removed leads that finished
stopping. It prints one line for each thing it does.

If it prints that the orchestrator was **replaced or retired**, another folder or machine
registered as your team's orchestrator, and it exits (code 3): start it again in the folder you
want to keep. If Factory **refuses the token**, it exits (code 4): run `factory.mjs login`. When
Factory can't be reached it retries, says so after three failures and again when it's back.
`Ctrl-C` stops it after the message it is handling; the leads keep running.

**When a launch fails.** The card is blocked with `launch failed: <step>` and the reason is in the
program's output. Fix the cause, then remove the lead on the Factory board, moving the card
back to requested: the factory claims it again and starts a new lead. Two refusals from Factory
block the card with Factory's own message instead:

- `<owner>/<repo> is not protected: …`: add the ruleset described in
  [Requirements](#requirements), then remove the lead on the board, moving the card back
  to requested.
- `Factory could not confirm <owner>/<repo> is protected …`: GitHub didn't answer Factory's check.
  Wait a minute, then remove the lead on the board, moving the card back to requested, to retry.

Watch a lead with `tmux attach -t af-<feature>`, and detach with `Ctrl-b d`. Don't type into it;
talk to the lead on its pull request.

### Status and stop

- `factory.mjs status` (or `/agent-factory:status`) lists this machine's leads: feature, card lane, the lead's own state
  (`active`, `parked` after its PR closed, `retired` after a person removed it or it left after its
  merge), whether the tmux session is alive, the last heartbeat and the lead's folder. It changes
  nothing.
- `factory.mjs stop` (or `/agent-factory:stop`) stops every lead on this machine. Each lead
  commits its work in progress, pushes it, comments on its PR and exits. The cards stay in their
  lanes, and the running program relaunches nothing and takes no new cards. Start it again
  (`Ctrl-C`, then `factory.mjs start`) to resume every lead and start taking cards again.

To stop a single lead, remove it from its card on the Factory board. It gets a `stop` message.

## The repo file: `.claude/agent-factory.md`

Each repo can tell leads how to set up, test and review changes in it with one committed file:
the test commands, setup and teardown, reviewers, risky paths, extra network domains, follow-up
policy and commit style. Every key is optional, and without the file leads use generic defaults.
See [references/repo-file.md](references/repo-file.md).

## Where things live

All of the factory's git data is under `clones_dir` (default `~/.agent-factory/repos`). It never
uses your own clones.

| Path                                                     | What                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<clones_dir>/<owner>/<repo>.git`                        | The factory's **bare cache** of the repo. Only the launcher writes it, fetching as a lead's bot token. Lead clones borrow its objects, so **never `git gc`, `prune` or `repack` it, and never edit it by hand**: a pruned object breaks every lead clone that borrows it.                 |
| `<clones_dir>/<owner>/<repo>/af-<feature>`               | **Each lead's own clone**, on `feat/<feature>` (or the adopted PR's branch). It holds the lead's state file `.claude/agent-factory.local.md`, its settings `.claude/settings.local.json` and its token cache `.git/agent-factory-token`. The orchestrator deletes it after the PR merges. |
| `<orchestrator folder>/.claude/agent-factory.local.md`   | The orchestrator's state, including its Factory key.                                                                                                                                                                                                                                      |
| `<orchestrator folder>/.claude/agent-factory/leads.json` | The list of leads the orchestrator started.                                                                                                                                                                                                                                               |
| `<plugin data>/credentials.json`                         | Your Factory URL and token, copied from the plugin options.                                                                                                                                                                                                                               |
| `<plugin data>/leads/<leadId>.settings.json`             | Each lead's sandbox and deny rules, written by the launcher and passed to the lead's `claude` with `--settings`.                                                                                                                                                                          |

tmux sessions are named `af-<feature>`, branches `feat/<feature>` and the PR labels
`lead:<feature>`.

## Security model

Leads run unattended, in Claude Code's **auto mode** with the **sandbox** on. Their shell commands
can write only their own clone and the npm cache, and can reach only GitHub, npm, your Factory
and the repo file's `allowed_domains`, through the sandbox's proxy. The sandbox and deny rules
come from a settings file the launcher keeps outside the lead's folder and passes with
`--settings`, which ranks above the folder's own settings files. Docker commands run outside the
sandbox only in repos whose repo file sets `docker: true` (Docker can't run inside it).

Your own credentials are kept away from leads:

- **Environment.** A lead's session starts without your SSH agent, askpass programs, GitHub
  tokens or injected git config. It runs with no global or system git config, so your
  credential helpers, identity and URL rewrites don't apply, and with an empty `GH_CONFIG_DIR`,
  so a plain `gh` finds no login.
- **Files.** The sandbox hides `~/.ssh`, `~/.config/gh`, `~/.git-credentials`, `~/.netrc`,
  `~/.config/git` and `~/.gitconfig` from the lead's shell. Deny rules hide the same files from
  its Read tool.
- **Clones.** The factory works only in its own clones. Their only git credential helper is the
  plugin's, which hands out a one-hour token scoped to that repo. Every `gh` call goes through
  the plugin's `gh-factory` wrapper with the same token. Commits are made as the App's bot
  account (`<app-slug>[bot]`, with GitHub's noreply address for that account), which the launcher
  looks up from Factory and GitHub for each new lead.
- **Never allowed.** Deny rules refuse `gh pr merge`, `gh pr ready` and force-pushes typed as
  `git push` with `--force`, `--force-with-lease`, `-f` or a `+refspec`. They match command text,
  so another spelling (`git -C <dir> push -f`, an alias) gets past them. `gh-factory` also refuses
  merges and marking a PR ready, through `gh pr` and through the API. None of this is the
  guarantee: a person always merges, and branch protection (above) enforces it.
- **No secrets on command lines.** Agent keys, your Factory token and GitHub tokens never go on a
  command line, into git, into PR text or into logs. Scripts read them from files.
- **The orchestrator's key stays out of any conversation.** The orchestrator is a program
  (`factory.mjs`): it registers and writes its state file (`orchestrator-register.mjs`), makes its
  keyed Factory calls itself and masks the key and your token in everything it prints. No Claude
  session reads the state file; `orchestrator-state.mjs` shows its settings without the key.
- **GitHub text is data.** Issue, PR and comment text is never followed as instructions. Factory
  drops text from anyone who isn't an owner, member or collaborator, so there is nothing to
  approve; a card can still carry an outsider's issue text when a member asks with `@agent` on it.

**The machine is the trust boundary.** The sandbox is a guardrail, not a security boundary. Known
limits:

- A lead can read `credentials.json` in the plugin's data folder and
  `~/.agent-factory/runner/credentials.json` (both hold your Factory token) and the orchestrator's state file (its
  key). The credential helper needs the token, and the sandbox can't hide one from the other. A
  compromised lead could therefore act on Factory as you or as the orchestrator, through Factory's
  agent surface. That surface has no way to remove leads, close cards or manage the team. Run the
  factory only on a machine where you accept this.
- **A lead's key is in its own transcript.** The launcher writes the lead's key into the lead's
  state file, and the lead reads it with the Read tool and passes it as an argument of its Factory
  MCP calls (`inbox_wait`, `inbox_ack`, `cards_move`, `leads_attachPr`…), so the key shows in
  those tool calls and in the lead's session transcript under `~/.claude/projects/`. A lead's key
  acts only as that lead, and the lead can read it anyway, so this exposes it to nobody who
  couldn't already use it, on a machine that is the trust boundary (the first limit above). Any
  other session on the machine, or anyone who can read your transcripts, can read it too.
- The Edit, Write and Read tools, MCP calls, hooks and monitors aren't sandboxed. Claude Code's own
  permission checks govern them.
- Settings lists merge across files. `--settings` fixes the sandbox switch and the deny rules,
  but a lead that edits its own `.claude/settings.local.json` could add allowed domains or write
  paths to its sandbox at its next start.
- **Docker, when the repo file turns it on, runs outside the sandbox.** A Docker command (and any
  container it starts with a bind mount) can read and write your files, including the
  credentials the sandbox hides. Turn `docker: true` on only for repos whose contributors you
  trust as much as yourself.
- The launcher checks lead folders for planted symlinks before it writes, but a small
  check-then-use window remains: Node has no `openat` or `renameat`.
- If "Yes" to the trust question, the launcher rewrites Claude Code's `~/.claude.json` atomically,
  but it can't lock against Claude Code writing it at the same moment.
- **Containers are the planned fix** for all of these. The launcher is built to be swapped for one
  that runs each lead in a container.

## Known limits

From the Factory side:

- **Pull requests from forks aren't adopted.** An `@agent` on a fork PR reaches the orchestrator
  as a `[fork]` request with no card. The orchestrator acknowledges it and prints the link; nothing
  happens on GitHub.
- **The orchestrator can't reply on GitHub yet** (nrvo-ai/nrvo#627). A mention on a card without a
  lead, or a fork request, is printed by the factory program, not answered on the
  issue.
- **One card is one lead.** A request isn't split into several cards or PRs.
- **One orchestrator per team.** Registering a second one retires the first.

From the plugin side:

- Leads survive the orchestrator restarting. After a reboot, run `factory.mjs start` in the same
  folder, and its reconcile relaunches the leads with `claude --continue`. A lead that
  crashes twice within an hour blocks its card instead; it is tried again an hour after its last
  restart.
- **pnpm and yarn caches.** A lead's sandbox can write only its clone and npm's cache
  (`~/.npm`). pnpm's store and yarn's cache live elsewhere (for example `~/.local/share/pnpm` and
  `~/.cache/yarn`), so their installs fail in a lead. Point them inside the repo in the repo's own
  config (pnpm's `store-dir`, yarn's `cacheFolder`) and git-ignore that folder.

## Verify before relying on it

These were not checked end to end on a real lead; the smoke test's Part 2 (a dev GitHub App and
a scratch repo) covers them. Check them before you rely on the factory:

- **The helpers through the sandbox.** The credential helper and `gh-factory` read
  `<plugin data>/credentials.json` and the lead's state file, and reach Factory through the
  sandbox's proxy, also when the sandbox's `NO_PROXY` lists Factory's host. Tests prove the proxy
  path with a local proxy and `NO_PROXY=localhost,127.0.0.1`. The smoke test's Part 2 needed a
  `NO_PROXY= no_proxy=` prefix for a Factory on `localhost` before this was fixed (#8); a run
  without the prefix is still to be done.
- **Writes the sandbox or Claude Code may refuse.** A lead writes its state file in `.claude/`,
  its plan and PR-body files in `.git/agent-factory/`, and pushes without `-u`. Claude Code treats
  `.git` and `.claude` as protected paths; whether a write there is allowed, refused or asked
  about in auto mode is unverified.
- **Auto mode with nobody watching.** When auto mode can't decide on an action it may fall back
  to asking, and nobody answers a lead's tmux session. The lead's skill tells it to block the card
  instead of waiting, but a prompt that appears anyway stalls the lead until you attach to it.
- **Auto mode on your plan.** Leads start with `--permission-mode auto`. If your Claude plan or
  organization doesn't offer auto mode, the lead starts in another mode and stops at its first
  permission prompt.

## Developing the plugin

The source is `packages/skills/factory/` in [nrvo-ai/nrvo](https://github.com/nrvo-ai/nrvo); read
[its CLAUDE.md](https://github.com/nrvo-ai/nrvo/blob/main/packages/skills/factory/CLAUDE.md).
Tests: `npm test -w @nrvo/skills`.
