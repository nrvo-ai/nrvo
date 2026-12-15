# agent-factory smoke test

> A record from `nrvo-ai/agent-factory`, moved here with the plugin in plan 5. Its Factory steps
> start the Node Factory (`apps/factory`) that has since been ported to Workers: start
> `workers/factory` as its README says instead. The plugin steps (`claude --plugin-dir
> plugins/agent-factory` with scratch settings) still hold.

This is the end-to-end check run by hand. Part 1 runs on one machine against a dev Factory with
no GitHub App. It was run on 2026-12-13, and its results are below. Part 2 is the full GitHub
path. It needs a dev GitHub App and a scratch repo. Its main path (steps 1 to 6, 8 and 9 below) was
run on 2026-12-13, and its results follow its steps.

Never use your real Claude Code setup for this. Run `claude` only in a scratch folder, with
`--plugin-dir` and a scratch `--settings` file, and stop everything you start.

## Part 1: local, no GitHub App

### Setup

1. **A dev Factory.** Run these in an nrvo checkout of `feat/factory-app`, or of `main` once
   nrvo-ai/nrvo#629 merges:

   ```bash
   docker compose -f compose.factory.yaml up -d          # Postgres on 127.0.0.1:54349
   export FACTORY_DATABASE_URL=postgres://autologger:autologger@127.0.0.1:54349/factory_dev
   export FACTORY_PUBLIC_URL=http://localhost:8791 FACTORY_REQUIRE_APPROVAL=0 DEV_LOGIN=1
   cd apps/factory/server
   node src/migrate.ts
   node src/seed.ts --email dev@example.com              # team "Factory dev", repo seed-org/seed-repo
   node src/main.ts                                      # API on :8791
   ```

   Leave the GitHub App variables unset. Setting `FACTORY_PUBLIC_URL` to the API's own origin
   lets the plugin reach `/mcp` without the web dev server. The seed is single-team: sign in as
   the email that owns the seeded installation, or your team will have no repo.

2. **A personal access token** for that person, through the dev login:

   ```bash
   curl -s -c cookies.txt localhost:8791/auth/dev-login -X POST \
     -H 'content-type: application/json' -H 'origin: http://localhost:8791' -d '{"email":"dev@example.com"}'
   curl -s -b cookies.txt localhost:8791/api/rpc/tokens.create -X POST \
     -H 'content-type: application/json' -H 'origin: http://localhost:8791' -d '{"name":"agent-factory smoke"}' > token.json
   ```

3. **A scratch settings file** (mode 0600, because it holds the token):

   ```json
   { "pluginConfigs": { "agent-factory": { "options": {
       "factory_url": "http://localhost:8791", "factory_token": "<token from token.json>" } } } }
   ```

   Optionally, add `permissions.allow` entries for the plugin's commands, so the run has no
   prompts to answer.

4. **The orchestrator session**, in a scratch git repo, with a cheap model:

   ```bash
   mkdir orc && git -C orc init -q && cd orc
   tmux -L afsmoke new-session -d -s orc -c "$PWD" claude --plugin-dir <repo>/plugins/agent-factory \
     --settings <scratch>/settings.json --model haiku
   ```

   Accept the trust dialog for the scratch folder.

### Steps and results (2026-12-13, Claude Code 2.1.346, haiku)

1. **The session starts.** The status bar shows `1 monitor`. The SessionStart hook wrote
   `credentials.json` (mode 0600, `http://localhost:8791`) to the plugin's data folder,
   `~/.claude/plugins/data/agent-factory-inline` with `--plugin-dir`. Delete that folder when
   you're done. **Pass.**

2. **`/agent-factory:orchestrate` registers.**
   - The prerequisites passed: tmux, git, gh, node 26, bwrap, socat, the credentials file and
     `me_get`.
   - It asked for the team, because the token's owner has two (Factory dev and the personal
     team).
   - It asked the trust question. The answer was "No".
   - It wrote the state file (mode 0600, added to `.git/info/exclude`), with `role:
     orchestrator`, `team_id`, `orchestrator_id`, `key`, `host`, `max_leads: 3`, `clones_dir:
     ~/.agent-factory/repos` and `trust_clones: false`.
   - The reconcile reported `No leads.`
   - Factory showed the new orchestrator row, with `last_seen_at` set. **Pass.**

   Observation: the model labelled "Yes" as "(Recommended)" in the trust question. The skill
   doesn't say to, and shouldn't steer the answer.

3. **The monitor starts listening. FAIL as written in the skill; a restart works instead.**
   - The skill tells the person to run `/reload-plugins`, because the state file didn't exist
     when the session started.
   - After `/reload-plugins`, the same monitor process (started 02:29:34, before registering)
     was still running. It was still sleeping silently as in a non-factory session, so no
     heartbeat reached Factory: `last_seen_at` stayed at 02:30:50 at 02:32:30.
   - `/reload-plugins` doesn't restart a running plugin monitor. After `/exit` and
     `claude --continue` in the same folder, a new monitor started (02:32:50) and heartbeated at
     02:32:51.
   - Fix needed: either the skill tells the person to restart the session, or the silent
     monitor watches for the state file to appear.

4. **An idle orchestrator wakes on a `new_request` and claims the card. Pass.** The test inserted
   a card and a pending message for the orchestrator directly in the database:

   ```sql
   insert into factory.cards (id, team_id, repo_id, title, body, source, source_number, issue_number, lane)
     values ('smoke_card_1', '<seed team id>', 'seed_repo', 'Add a smoke test page', 'Plain page that says ok.', 'issue', 90, 90, 'requested');
   insert into factory.messages (id, team_id, target, card_id, kind, state, repo_full_name, number, url, author_login, author_association, body)
     values ('smoke_msg_1', '<seed team id>', 'orchestrator', 'smoke_card_1', 'new_request', 'pending', 'seed-org/seed-repo', 90,
             'https://github.com/seed-org/seed-repo/issues/90', 'dev', 'OWNER', '@agent please add a smoke test page');
   ```

   Before inserting, the seed's own Requested and Starting cards and its pending `new_request`
   were set aside, so the setup reconcile wouldn't claim them. They were put back afterwards.

   Inserted at 02:33:10. A row inserted by SQL doesn't wake Factory's long poll, so the
   monitor's next `inbox.wait` found it. The session showed:

   ```
   ● Monitor event: factory: new_request on seed-org/seed-repo#90 (card smoke_card_1, message smoke_msg_1). Read it, then acknowledge it. · Factory inbox
   ```

   Factory's change log then had `cards.claim` at 02:33:50, `cards.move` at 02:33:55 and
   `inbox.ack` at 02:33:55, all via `mcp`. The message ended `answered`.

5. **How far the launcher got: step 3, `leads.register`.**
   - The launcher read the orchestrator file, got the card and picked the feature name.
   - `leads.register` failed with `unavailable`: Factory labels the issue `lead:<feature>` on
     GitHub while registering, and with no App it answers "This server has no GitHub App
     configured (…)".
   - No lead was registered, so the launcher didn't block the card itself. The orchestrator
     followed its skill for that case and blocked it:

   ```
   lane: blocked   prev_lane: starting   orchestrator_id: orc_9psqmb7h08q3ay   lead_id: (none)
   blocked_reason: launch failed: This server has no GitHub App configured (the operator sets GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY_PATH, GITHUB_WEBHOOK_SECRET and GITHUB_APP_SLUG).
   ```

   Nothing was created under `~/.agent-factory`, and no lead tmux session started. The plan
   expected the run to stop at the clone; it stops one step earlier, because registering needs
   GitHub.

6. **Status and stop scripts.** `node scripts/status.mjs <orc> <data>` printed `No leads.`.
   `node scripts/stop.mjs <orc>` printed `Stopped 0 leads.` and wrote `stopped_at` into the
   orchestrator's state file. Both exited 0.

7. **Clean-up.**
   - Stopped the session (`/exit`), the scratch tmux server and the API.
   - Deleted the plugin data folder and the scratch folder.
   - Removed the test's rows from `factory_dev`: the card, the orchestrator, the tokens, the dev
     sessions, the change-log rows, and a second user and team the run had seeded by mistake. Put the seed's cards and
     message back; their before/after rows compare equal.

### Also found

`claude --continue` in a folder with no conversation exits at once with `No conversation found
to continue` (exit 1). Checked in a new scratch folder. A relaunch uses `claude --continue`, so
with `trust_clones: false` a lead that blocked on "trust needed" never starts once the person
trusts its folder:

- the first relaunch exits at once;
- the next reconcile finds `crashedTwice` and blocks the card with "lead crashed twice".

Fixed since (final review wave): a relaunch in a folder with no conversation starts afresh with
the first prompt and doesn't count as a crash, and the monitor picks up a new state file without
a restart.

## Part 2: the full GitHub path

This needs a dev GitHub App, a webhook relay (smee) to the API, and a scratch repo the App is
installed on, with a ruleset on its default branch requiring one approving review and dismissing
stale approvals (Factory reads rulesets only; classic branch protection doesn't count, and Factory
refuses the lead a token without the ruleset).

**Setup: run `/agent-factory:create-github-app`** (in a scratch `claude --plugin-dir
plugins/agent-factory` session, as above). It registers the App with Factory's permissions and
events (Members: read included), writes the key and the `GITHUB_*` lines into the Factory
checkout's git-ignored `.env.factory`, verifies the App, and creates the public scratch repo with
`main` protected by a ruleset. Then install the App on the scratch repo from Factory's Setup page (step 1).
nrvo's `apps/factory/docs/factory.md` describes the same App by hand.

1. Start the dev Factory with the App variables set, plus the worker
   (`npm run dev:worker -w @nrvo/factory-server`) and the web app. Sign in, claim the install on
   Setup, and create a personal access token.
2. Start the orchestrator in a scratch folder as in Part 1, with `--plugin-dir` and the scratch
   settings. Run `/agent-factory:orchestrate`. Answer either way to the trust question (with "No",
   run `claude` once in the lead's folder, accept, then `/exit`, and check the lead starts within
   30 minutes). Accept or decline the allow rules it offers.
   Also check the items under "Verify before relying on it" in the plugin README: the helpers mint
   tokens from inside the sandbox through its proxy, the lead's writes in `.claude/` and
   `.git/agent-factory/` and its `git push` work, and auto mode never stalls it on a prompt.
3. Open an issue on the scratch repo and comment `@agent build this`.
   - Expect: the card appears in Requested and the orchestrator wakes and claims it.
   - `~/.agent-factory/repos/<owner>/<repo>.git` appears, and the lead's clone appears at
     `…/<repo>/af-<feature>`.
   - `tmux ls` shows `af-<feature>`.
4. `tmux attach -t af-<feature>`, and watch without typing.
   - Expect: a draft PR labelled `lead:<feature>`, opened by the App's bot, with commits by
     the App's bot account (`<app-slug>[bot]`). The card moves to Building.
   - Then a plan in the PR body, a build, tests, the end review, the feature report, and the
     card in In review.
5. Check the lead's isolation by reading its files (don't type into its pane).
   - `<lead>/.claude/settings.local.json` has the sandbox, the deny rules and `denyRead`.
   - `.git/config` names only the factory helper.
   - `git log` shows the bot.
6. Comment on the PR as a repo member: "please rename X".
   - Expect: the lead wakes, pushes a change and replies on the PR.
   - The message is acked with the reply's URL.
7. Comment as an outsider. Expect: Factory drops it (the worker's job reads `skipped: author
   <login> not trusted`), nothing reaches the lead, and there is nothing to approve.
8. Try to merge from the lead's side: nothing should. The ruleset blocks the bot, and
   `gh-factory pr merge` is refused.
9. Merge the PR as a person.
   - Expect: the lead deregisters, sets `done`, and its tmux session closes.
   - The next reconcile (or `node scripts/status.mjs <orc> <data> --prune`) removes the lead's
     folder and its `leads.json` entry.
10. Run `/agent-factory:stop` while a second lead is building.
    - Expect: it pushes its work in progress, comments "Stopped mid-flight", and exits.
    - Then `/agent-factory:orchestrate` resumes it.
11. Kill a lead's tmux session by hand.
    - Expect: the next reconcile relaunches it.
    - Killing it twice within an hour blocks the card with "lead crashed twice".
12. Stop everything. Delete the scratch repo's branches, the plugin data folder and
    `~/.agent-factory/repos/<owner>/<repo>*`, and remove the trust entries the launcher added to
    `~/.claude.json`.

### Results (2026-12-13, Claude Code 2.1.346, Sonnet 5.5)

**Result: PASS for the main path**, from an `@agent` issue to a merged PR with its lead cleaned
up. It took 5 minutes 14 seconds from the issue to the lead's exit, and nothing needed a person
apart from the review and the merge. The lead hit one plugin bug and found its own way round it
(finding 1). Steps 7 (outsider comment), 10 (`/agent-factory:stop` mid-flight) and 11 (killing a
lead by hand) were not run.

#### Setup used

- **Factory**: nrvo `feat/factory-app` at f63e23f, on Postgres `factory_dev`. Four lines were
  added to `.env.factory`: `FACTORY_DATABASE_URL`, `FACTORY_PUBLIC_URL=http://localhost:5184`,
  `FACTORY_REQUIRE_APPROVAL=0` and `DEV_LOGIN=1`. Running: the API (`npm run dev`, :8791), the
  worker, the web app (:5184) and `npx smee-client` forwarding to `:8791/hooks/github`.
  `/healthz` answered ok, and `/api/capabilities` answered `github: true`,
  `appSlug: factory-dev-kwcantrell`.
- **App and repo**: the dev App `factory-dev-kwcantrell`, private, with OAuth during install. The
  scratch repo `kwcantrell/factory-smoke` is public. `main` is protected: a PR with 1 approving
  review, admins not enforced, no force-push.
- **Account**: the dev login `smoke2@example.com`, whose team is its personal team. A personal
  access token came from `tokens.create`.
- **Install**: the person did it in their own browser, signed in to the dev board as the same
  dev-login email: Setup → Install the GitHub App → their account → Only select repositories →
  factory-smoke → Install & Authorize. Then `installations.list` showed installation 192261899
  claimed by the team, and `repos.list` showed `kwcantrell/factory-smoke`. The redirect carried
  Factory's `state`, and smee forwarded the deliveries with `202`.
- **The plugin was installed at user scope; `--plugin-dir` was not used.** The launcher starts
  each lead as `claude --settings <file> --permission-mode auto <prompt>`. A `--plugin-dir` given
  to the orchestrator doesn't reach the leads, so a lead started that way would have no monitor,
  no lead skill and no hooks. So, for the run only:
  - `claude plugin marketplace add <this worktree>`, then
    `claude plugin install agent-factory@agent-factory --scope user`.
  - `claude plugin configure agent-factory@agent-factory --values-stdin` set `factory_url` and
    `factory_token`. The token was piped in, so it never went on a command line.
  - Both the orchestrator and the leads then share the data folder
    `~/.claude/plugins/data/agent-factory-agent-factory`.

  All of this was undone afterwards. The "use `--plugin-dir`" advice at the top of this page
  applies to Part 1 only.
- **Model**: the person's default model is opus.
  - The orchestrator ran in its own tmux server (`tmux -L afsmoke2`), started with a clean
    environment plus `ANTHROPIC_MODEL=sonnet`, and with `claude --model sonnet`.
  - The launcher's `tmux new-session` connects to the server named in `$TMUX`, so the leads
    started on that same server and inherited `ANTHROPIC_MODEL`. Every session and every subagent
    ran `claude-sonnet-5-5`.
  - The plugin's own agents pin `model: sonnet` anyway.
- **Orchestrator setup**: in a scratch git repo, `/agent-factory:orchestrate` with
  `clones_dir: <scratch>/clones`. The answer to the trust question was Yes, and the allow rules
  were added. Registration and the reconcile took about 1m45s. The monitor heartbeated:
  `last_seen_at` was updated.

#### Timeline

| Time (UTC) | Event                                                                                                                                                                                                 |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 03:52:15   | `gh issue create` as kwcantrell: "Add a Contributing section to the README", body `@agent please …`                                                                                                   |
| 03:52:19   | Webhook processed: card created in Requested, `new_request` message to the orchestrator                                                                                                               |
| 03:52:28   | Orchestrator woken by its monitor, `cards_claim`, launcher: bare cache `<clones>/kwcantrell/factory-smoke.git`, clone `…/factory-smoke/af-add-a-contributing-section-to-the-readme`, `leads.register` |
| 03:52:29   | tmux `af-add-a-contributing-section-to-the-readme` up; lead on Sonnet 5.5, auto mode, `1 monitor`; orchestrator acks (03:52:31)                                                                       |
| 03:53:06   | Draft PR #2 opened by `app/factory-dev-kwcantrell`, label `lead:add-a-contributing-section-to-the-readme`; card → Building                                                                            |
| 03:53:22   | Plan review (agent-factory:plan-reviewer) clean; plan put in the PR body                                                                                                                              |
| 03:54:44   | Build (a general-purpose task agent) committed and pushed by the lead                                                                                                                                 |
| 03:55:35   | End review (agent-factory:code-reviewer) clean                                                                                                                                                        |
| 03:55:47   | Feature report in the PR body; card → In review                                                                                                                                                       |
| 03:56:18   | kwcantrell comments "Please make it one sentence shorter."                                                                                                                                            |
| 03:56:32   | Lead pushes `fca9cf0` (one sentence) and replies on the PR; acks the message with the reply URL (03:56:36). 14 s from comment to reply                                                                |
| 03:56:59   | kwcantrell: `gh pr ready`, `gh pr review --approve`, `gh pr merge --squash` (merged 03:57:04)                                                                                                         |
| 03:57:07   | Card → Merged; `merged` message to the lead                                                                                                                                                           |
| 03:57:24   | Lead acks, `leads_deregister` (lead `retired`), `status: done`                                                                                                                                        |
| ≤03:57:29  | Lead's tmux session gone (stop hook at `done`)                                                                                                                                                        |

#### Checks

- **Isolation (step 5)**: Pass.
  - The lead's `.claude/settings.local.json` has the sandbox (allowed domains: github.com,
    api.github.com, `*.githubusercontent.com`, registry.npmjs.org, localhost), the deny rules and
    `denyRead`.
  - `.git/config` has `credential.helper=` and then only the factory helper.
  - `git log` shows `agent-factory[bot] <agent-factory@users.noreply.github.com>` as author and
    committer.
  - The lead's writes to `.claude/agent-factory.local.md` and `.git/agent-factory/*`, and its
    `git push` without `-u`, all worked in auto mode with no prompt.
  - No permission prompt ever stalled the lead.
- **Review loop (step 6)**: Pass. `comment` message `answered`, with `reply_url` set.
- **Merge guard (step 8)**: Pass. Run from the lead's folder (no token is fetched for these):
  - `gh-factory … -- pr merge 2 …` was refused: `gh-factory: refused: gh pr merge is for a
    person, never a lead`, exit 2.
  - `… -- api -X PUT repos/…/pulls/2/merge` was refused: `refused: gh api calls to a merge
    endpoint are for a person, never a lead`, exit 2.
  - `… -- pr ready 2` was refused, exit 2.
  - On GitHub, the PR was `isDraft: true`, `mergeStateStatus: BLOCKED`,
    `reviewDecision: REVIEW_REQUIRED` until kwcantrell marked it ready and approved it. Branch
    protection has no bypass list.
  - A real merge attempt with the App's token was not made.
- **Merge (step 9)**: Pass. The lead deregistered, set `done` and its session closed.
  - The orchestrator was not woken, so the lead's folder and its `leads.json` entry stayed.
    `node scripts/status.mjs <orc> <data> --prune` removed them: `pruned
    add-a-contributing-section-to-the-readme (merged)`, after which `leads.json` was `[]`.

#### Findings

1. **`gh-factory` and the credential helper can't reach a Factory on `localhost` from inside the
   lead's sandbox.**
   - The lead's first `gh-factory` call failed with
     `gh-factory: cannot get a GitHub token (unavailable)`, exit 1.
   - Cause: the sandbox sets `HTTPS_PROXY=http://…@127.0.0.1:3128` and
     `NO_PROXY=localhost,127.0.0.1,::1,…`, so Node's `--use-env-proxy` goes straight to
     `localhost:5184`, which the sandbox's network blocks.
   - The lead diagnosed it itself. From then on it prefixed every `gh-factory` call and
     `git push` with `NO_PROXY= no_proxy=`, so they went through the proxy, which allows
     `localhost`. It also filed the problem as a follow-up in its PR report.
   - The initial `git ls-remote` worked only because the repo is public.
   - This affects dev and any Factory URL on a host in `NO_PROXY` (localhost, private ranges). A
     public Factory URL is not affected.
   - Fixed after this run (nrvo-ai/agent-factory#8): both helpers run Node without
     `NO_PROXY`/`no_proxy` (`env -u` in their shebangs and in the clone's `credential.helper`), so
     their Factory request always goes through the proxy when one is set. `gh` gets `NO_PROXY`
     back. No prefix is needed any more; the next Part 2 run should confirm it.
2. **The stop gate fired while the build task agent was still running.**
   - The message was `Commits after the end review: run the end review, or move the card to
     blocked …`. The only commit after BASE was the lead's empty "start" commit, and
     `end_reviewed` wasn't set yet.
   - The lead avoided ending its turn by long-polling `inbox_wait` (55 s, then 45 s) until the
     task finished. The lead file ended with `gate_blocks: 1`.
   - It cost no tokens, but a longer build would have spent several turns this way, and it was a
     near miss for the "refused twice, then blocked" rule. The gate should probably not count the
     empty start commit, or should ignore turns ended while a background task runs.
3. **A merged lead's folder is not pruned on its own.** `reconcileNeeded` wakes the orchestrator
   only for a lead that is down, a waiting request or a stranded card. A merged and retired lead
   matches none of these, so the folder and its `leads.json` entry stay until the orchestrator is
   woken for something else. The README says the reconcile removes merged leads' folders, which is
   only true when a reconcile runs. `<plugin data>/leads/<leadId>.settings.json` also stays after
   `--prune`.
4. **The orchestrator's key shows in its terminal and transcript.**
   - The Write tool's preview of `.claude/agent-factory.local.md` printed the whole file,
     including `key: fak_…`, in the orchestrator's pane. It is also in the session transcript
     under `~/.claude/projects/`.
   - The skill's rule "keys stay out of … a reply" is met, but the key is on screen.
   - Fixed after this run (nrvo-ai/agent-factory#11): `orchestrator-register.mjs` registers and
     writes the state file, `orchestrator-state.mjs` shows and changes its settings without the
     key, and `orc-call.mjs` makes the orchestrator's keyed calls (`cards_claim`, `cards_move`,
     `inbox_wait`, `inbox_ack`). The skill no longer reads or writes the file, so the key is in no
     tool call. A lead's key still shows in its own transcript (README, "Security model").
5. **The allow-rules question didn't show the exact rules.** Step 7 of the skill says to show
   them. The question summarized them in a sentence, and the rules were shown only as the Write
   tool's preview after the answer.
6. **A stale reply to the approval.** On the `review` message (approve), the lead replied: "The PR
   is still a draft; marking it ready and merging are yours to do". By then kwcantrell had already
   marked it ready, 5 s before. Harmless, but the lead should check `isDraft` before saying so.
7. **Small things.**
   - The issue itself got no `lead:` label; only the PR did.
   - Commits are authored `agent-factory[bot] <agent-factory@users.noreply.github.com>`, which
     GitHub doesn't link to the App's bot account. The PR's commit authors show as an unlinked name
     plus the `Co-Authored-By` Claude.
   - The leads' status line shows `gh auth login for PR status` (the empty `GH_CONFIG_DIR`).
   - The leads' status line also shows a sandbox notice about SSH and GnuPG credentials.

#### Done by hand

- The App install and claim, in the person's browser (by design).
- Marking the draft PR ready, approving and merging, as kwcantrell (by design).
- `status.mjs --prune` for the merged lead (finding 3).
- The user-scope plugin install and options, and the tmux server with `ANTHROPIC_MODEL`
  (see Setup used).

#### Cost

- Two `claude` sessions: the orchestrator ($0.40 shown in its status line) and one lead.
- The lead ran three subagents: plan-reviewer, a general-purpose builder and code-reviewer.
- All on `claude-sonnet-5-5`.

#### Clean-up

- Stopped: the orchestrator and its tmux server, the API, worker, web and smee relay, and the
  agent-browser session.
- Uninstalled the plugin, removed the marketplace and both options, and deleted the plugin's data
  folder.
- Removed the two trust entries added to `~/.claude.json`: the orchestrator's scratch folder and
  the lead's clone. Also removed the two scratch sessions' transcript folders under
  `~/.claude/projects/`.
- Deleted the scratch folders.
- Kept: the GitHub App and its installation, factory-smoke's issue #1 and PR #2 (merged), the
  `feat/add-a-contributing-section-to-the-readme` branch on GitHub, Factory's rows in
  `factory_dev`, and the four lines added to `.env.factory`.

## Part 3: confirmation run (#8, #11)

### Results (2026-12-13, Claude Code 2.1.346, Sonnet 5.5, plugin at 94d4dfd)

**Result: PASS.** Both fixes hold against the real dev App, and the main path ran again from an
`@agent` issue to a merged PR with its lead exited.

#### Setup used

As in Part 2, with these differences:

- Factory at nrvo `feat/factory-app` f63e23f, the same `.env.factory`, Postgres `factory_dev`
  and installation 192261899. The App was already installed on `kwcantrell/factory-smoke`, so no
  person step was needed.
- A fresh personal access token from `tokens.create` through the dev login (with `curl` and a
  cookie jar, not a browser). It was revoked with `tokens.revoke` at the end.
- The orchestrator ran in `tmux -L afsmoke3` with `ANTHROPIC_MODEL=sonnet` and
  `claude --model sonnet`. Its pane output was also logged with `tmux pipe-pane`, because Claude
  Code's alternate screen keeps no scrollback.
- Trust: Yes. Allow rules: Add them.

#### Timeline

| Time (UTC) | Event                                                                                                      |
| ---------- | ---------------------------------------------------------------------------------------------------------- |
| 04:44:10   | `/agent-factory:orchestrate`; `orchestrator-register.mjs` at 04:44:19; idle at 04:44:52                    |
| 04:45:05   | `gh issue create` #3 "Add a short Support section to the README"                                           |
| 04:45:14   | Orchestrator `cards_claim` (through `orc-call.mjs`); launch at 04:45:17; `inbox_ack` at 04:45:20           |
| 04:45:28   | Lead's first `gh-factory` call: works, with no prefix                                                      |
| 04:45:32   | Lead's first `git push` (the empty start commit): works, with no prefix                                    |
| 04:45:37   | Draft PR #4 opened by `app/factory-dev-kwcantrell`, label `lead:add-a-short-support-section-to-the-readme` |
| 04:46:08   | Build commit pushed; end review (agent-factory:code-reviewer) follows                                      |
| 04:46:34   | Card → In review (89 s after the issue)                                                                    |
| 04:46:37   | kwcantrell comments "Please make it one sentence."                                                         |
| 04:46:56   | Lead pushes `e1282fa` and replies on the PR (19 s); message answered with `reply_url` at 04:46:58          |
| 04:49:54   | kwcantrell: `gh pr ready`, approve, `gh pr merge --squash` (merged 04:49:58)                               |
| 04:50:09   | Lead answers the `review` and `merged` messages and retires                                                |
| ≤04:50:17  | Lead's tmux session gone                                                                                   |

To exercise `cards_move`, a second issue (#5, "Add a short Security section to the README") was
opened at 04:50:55. Its lead started at 04:51:09 and opened draft PR #6. Its tmux session was killed
by hand twice (04:51:19 and 04:53:39), each time followed by "Run a reconcile now." typed into the
orchestrator. The first reconcile relaunched it (and pruned the merged Support lead). The second
reported `crashedTwice`, and the orchestrator ran `cards_move` (04:53:48): card #5 is `blocked`
with "lead crashed twice; see kali:<leadDir>". This is also the first run of Part 2's step 11, and
it passed.

#### Checks

- **#8 (helpers and `NO_PROXY`): confirmed.**
  - The lead's first `gh-factory` call (04:45:28) fetched a token and ran `gh`: `repo view`
    returned JSON and no `cannot get a GitHub token` appeared. Its only error was the lead's own
    `issue view --json …,authorAssociation`, a field `gh issue view` doesn't have (finding 1).
  - The lead's first `git push` (04:45:32) created the branch on GitHub. Every later push and
    `gh-factory` call worked too.
  - No command in the lead's transcript mentions `NO_PROXY`, `no_proxy` or a proxy at all.
- **#11 (orchestrator key): confirmed.** A script read the key from the state file and checked,
  printing only found or not found. Checks ran after registration and the two questions, after the
  first claim, launch and ack, after the merge, and after the `cards_move`. The last one:
  - Transcript (`~/.claude/projects/<scratch orc>/*.jsonl`, one file): key **not found**. No
    `fak_` substring at all.
  - Pane (a capture plus the full `pipe-pane` log, 153 KB): key **not found**. No `fak_` substring.
  - The orchestrator's keyed calls were all `orc-call.mjs`: `inbox_wait`, 2 × `cards_claim`,
    2 × `inbox_ack` and `cards_move`. It never opened the state file.
- **Monitor line**: both sessions got `factory: <kind> on <repo>#<n> (card …, message …). Read it,
  then acknowledge it.` (the orchestrator's `new_request`, the lead's `comment`), and both acked.
  The lead and orchestrate skills quote the same line.
- **Allow rules (Part 2 finding 5): fixed.** The orchestrator listed every rule before asking.

#### Findings

1. **The lead asked `gh issue view` for `authorAssociation`.** The lead skill says to weigh each
   message by `authorAssociation`, and the lead put that field into `gh issue view --json`, which
   doesn't support it (`gh` has it only through the API). The call failed, the lead retried without
   it at once, and nothing else was affected. The skill could say where the field comes from (the
   Factory message, or `gh api`).
2. **A merged lead's folder is still not pruned on its own (#10).** After the lead exited at
   04:50:17, its folder stayed. The orchestrator, woken at 04:51 by the second issue, said "The
   next reconcile will clear it away." The reconcile I asked for at 04:51:20 pruned it.
3. The lead noted in its reply that issue #3 asked for two sentences and it followed the newer
   request. That's right.

#### Clean-up

- Stopped: the orchestrator's tmux server (and the second lead's session), the API, worker, web
  app and smee relay.
- Revoked the run's personal access token. Uninstalled the plugin, removed the marketplace and
  the plugin's data and cache folders. Removed the three trust entries added to `~/.claude.json`.
  `~/.claude/settings.json`, the `~/.claude.json` project keys, the `.credentials.json` key list and
  the plugins JSON files match the backups (two plugins files differ only in their own refresh
  timestamps).
- Deleted the scratch folder and the three scratch sessions' transcript folders.
- Kept: the App, the repo's history (issue #3 and PR #4 merged; issue #5 and draft PR #6 open,
  with its branch), Factory's rows (card #5 blocked, its lead active, orchestrator
  `orc_4b6jdg42qy4bt0`), and `.env.factory`.

## Part 4: first run against production Factory

### Results (2026-12-13, Claude Code 2.1.346, Sonnet 5.5, plugin at b84e917, then 17b92fa)

**Result: PASS**, after one Factory-side hold and one plugin fix. An `@agent` issue on a real
nrvo-ai repo went to a merged PR through production Factory, with a member's comment answered on
the way and the lead gone after the merge.

#### Setup used

- **Factory**: production at `https://factory.nrvo.ai`, nrvo `feat/factory-app` at 57b6a08, in
  its own LXD container behind a Cloudflare Tunnel (nrvo `apps/factory/docs/deploy.md`). Google
  sign-in; no dev login.
- **App**: `nrvo-factory`, owned by nrvo-ai, created with the `create-github-app` tool (PR #14),
  installed from Factory's Setup page on all nrvo-ai repos and claimed by the person's team.
- **Repo**: `nrvo-ai/factory-smoke`, public, `main` protected (1 approving review, stale reviews
  dismissed, no force push or deletion, admins not enforced).
- **Account**: the person's own, with a personal access token from Setup, piped into
  `claude plugin configure --values-stdin` from a 0600 file.
- **Plugin**: installed at user scope from this worktree (a directory marketplace, so Claude Code
  reads it from the folder). The orchestrator ran in `tmux -L afprod` with `ANTHROPIC_MODEL=sonnet`
  and `claude --model sonnet`, in a scratch git repo. Trust: Yes. Allow rules: Add them.

#### Timeline

| Time (UTC) | Event                                                                          |
| ---------- | ------------------------------------------------------------------------------ |
| 07:41      | `/agent-factory:orchestrate`: registered, reconciled, idle                     |
| 07:46:18   | Issue #1 "Add a short Contributing section to the README", `@agent build this` |
| 07:46:20   | Delivered (202). The card was made **held** (finding 1)                        |
| ~07:50     | The person approves it on Held, and makes their org membership public          |
| 07:50:16   | Orchestrator claims it and starts the lead; draft PR #2 by `app/nrvo-factory`  |
| ~07:55     | Card → In review. Commits authored by the wrong account (finding 2)            |
| 08:03:40   | Fix pushed (17b92fa)                                                           |
| 08:09:52   | Issue #3 "Add a short Support section to the README", `@agent build this`      |
| 08:10:04   | Lead started (12 s, no hold); draft PR #4, label at 08:10:29                   |
| 08:14:03   | kwcantrell: "make it one sentence"                                             |
| 08:14:21   | Lead pushes `c69195f` and replies (18 s)                                       |
| 08:15:17   | kwcantrell marks PR #4 ready; approves at 08:16:55                             |
| 08:17:02   | Lead replies to the approval, saying the PR "is still a draft" (finding 3)     |
| 08:17:26   | Merged by kwcantrell; card `merged`; the lead's tmux session is gone           |

#### Checks

- **Webhooks through the tunnel**: every delivery answered 202. A signed ping redelivered after
  setup got 202.
- **Commit author (after the fix)**: PR #4's commits are `nrvo-factory[bot]
  <368472481+nrvo-factory[bot]@users.noreply.github.com>`, which GitHub links to the App's bot
  account (type Bot).
- **Lead isolation**: as before. The sandbox is on, with 16 deny rules and 6 `denyRead` paths, and
  the clone's only credential helper is the factory's (after an empty reset).
- **#11 (orchestrator key)**: the key is in neither the orchestrator's transcript nor its pane
  log. Neither contains a `fak_` substring.
- **Merge**: only the person merged. `main` needs an approval the bot can't give.

#### Findings

1. **A private org member's request was held** (Factory). GitHub reports a member whose
   membership is private as `CONTRIBUTOR` on a public repo. Factory trusts only `OWNER`, `MEMBER`
   and `COLLABORATOR`, so it held the person's own `@agent` issue, and the orchestrator never saw
   it. Approving it on Held, or making the membership public, unblocks it. Fixed in Factory
   (nrvo `feat/factory-app` 2cdda90): the worker asks GitHub whether such a sender is an org
   member (the App has Members: read) before holding.
2. **Leads committed as an unrelated GitHub account** (plugin). The fixed author
   `agent-factory[bot] <agent-factory@users.noreply.github.com>` is linked by GitHub to the
   organization `agent-factory`, which has nothing to do with the factory. Fixed in 17b92fa: the
   launcher looks up the App's bot account (spec, "Changes during the build").
3. **A stale "still a draft" reply again** (plugin; Part 2 finding 6). The lead answered the
   approval 1m45s after the person marked the PR ready. It should check `isDraft` before saying so.
4. **A merged lead's folder is still not pruned on its own** (#10).
5. **The leads' tmux sessions started on the default tmux server**, not the orchestrator's
   `-L afprod` server as in Part 2. Harmless, but `tmux -L <name> ls` doesn't show them.
