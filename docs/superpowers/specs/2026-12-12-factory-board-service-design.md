# Factory: the board service and GitHub App — design

Date: 2026-12-12
Status: draft for approval
Scope: project 1 of 3 (see "The three projects")

## Intent

nrvo-ai is turning its prototype agent factory (`plugins/nrvo-dev` in `nrvo-ai/nrvo`) into a real
one, in `nrvo-ai/agent-factory`. In the prototype, a person types `/nrvo-dev:task` into a terminal
session; that session splits the work, runs feature-lead subagents that each end at a draft PR,
and then everything stops. Review comments, red CI and follow-ups wait for someone to start a new
session by hand, and the whole thing knows only the nrvo repo.

The factory makes **GitHub the place people talk to agents**, and makes the state of all work
durable and visible on a **board**. The board is a new nrvo app, **Factory** (`apps/factory`), and
the end goal is a hosted service: people sign up, install the Factory GitHub App on their repos,
and run their own orchestrator against it.

The model to beat was super-board (EricTechPro/super-board): what the user liked there is that
**state lives somewhere durable** (it uses a GitHub Project), so runs survive restarts. Factory
keeps that idea but owns the board itself, as an nrvo app.

## The three projects

1. **This document:** the Factory board service and the Factory GitHub App.
2. The `agent-factory` Claude Code plugin: the orchestrator, tmux-session leads, the generic parts
   extracted from `nrvo-dev`, `.local.md` state. Brainstormed separately, after this one.
3. Slimming `nrvo-dev` down to the nrvo-specific add-on (stack, fixtures, nrvo reviewers).

This document describes the agent side only as far as the service has to serve it.

## How the whole system works (context)

```
GitHub (issues, PRs, comments, CI)
   │  webhooks                         ▲  comments, pushes, PRs as factory[bot]
   ▼                                   │  (installation tokens issued by Factory)
Factory service (apps/factory) ────────┤
   │  ops over MCP / RPC               │
   ▼                                   │
Orchestrator session (one per account, long-running `claude` on a user's machine)
   │  starts and tracks leads; talks only to Factory
   ▼
Lead sessions (one per feature, each its own `claude` in a tmux session + worktree)
   └─ owns one draft PR from start to merge; the only part that acts on GitHub
```

- **Orchestrator** (decided): a long-running Claude Code session with the plugin. It talks only
  to the board: it takes new requests, starts a lead for each, and tracks them. It never acts on
  GitHub.
- **Lead** (decided): one per feature, modelled on the multi-agent-swarm pattern — its own
  `claude` process in its own tmux session and git worktree, with a `.local.md` holding its card,
  branch, PR and orchestrator. It opens a **draft PR at the start**, lives **until the PR is
  merged**, and is the only component that talks to GitHub.
- **Factory** (this project) holds the state, receives GitHub's webhooks, routes messages to the
  right agent and issues the GitHub tokens agents act with.

## First version (decided)

v1 runs **for nrvo-ai only**: a **private** GitHub App registered on the `nrvo-ai` org and one
Factory instance serving nrvo-ai's repos. Everything is still built per account (tenancy,
installation routing, the claim flow, roles) so the service can open to other accounts later
without a redesign. Making the app public, open sign-up and a public production deployment are
**later work**, not this project. Someone in nrvo-ai registers the app (name, webhook URL,
permissions, private key, webhook secret); a second app for local development is expected, with
webhooks reaching a dev stack through a tunnel or webhook forwarder (builder's choice).

## Goals

- Anyone can sign up for an account, install the Factory GitHub App on their org or repos, and
  point their own orchestrator at it.
- Every piece of work is a card on a live web board showing its lead, PR and status.
- A message written on GitHub reaches the right agent (routing below) and the agent's reply lands
  back in the same thread.
- Waiting agents are woken by a long-poll op, not by polling and not by a public URL on the
  agent's machine.
- Agents act on GitHub as `factory[bot]` with short-lived tokens scoped to one repo.
- State survives restarts of the orchestrator, of a lead, and of the service.
- Every agent write is attributed and undoable, like every nrvo app.

## Non-goals

- Running agents. Factory never starts a Claude session or calls an LLM (nrvo rule: "Apps never
  call an LLM"). Agents are MCP clients that come to it.
- Merging. A person always merges a PR; no op merges or marks ready.
- The plugin, the orchestrator's behaviour, and lead lifecycles beyond what the ops need
  (project 2).
- Billing, plans and quotas for the hosted service.
- In v1: the public GitHub App, open sign-up and public production deployment (see First
  version).
- GitHub Enterprise Server, GitLab, other forges.

## Anti-goals (it fails even if it works, if…)

- …a stranger's comment on a public repo can make an agent act without a member approving it.
- …an agent's GitHub actions look like a person's, or can reach repos the account did not install
  the app on.
- …a message is lost or silently dropped because the orchestrator or a lead was offline. A missed
  message must stay visible on the board until something answers it.
- …one account can see or affect another account's cards, repos or messages.

## Constraints

- Built on the nrvo platform as an app under `apps/factory`, following
  `docs/developers/new-app.md` and `new-app/touchpoints.md` (Study is the reference for server and
  web; AutoLogger for README, ARCHITECTURE, compose and Dockerfile).
- Every capability is an op (`noun.verb`), authorized inside `run`, with writes recorded.
  Missing access answers `not_found`.
- **"No bespoke REST routes."** The GitHub webhook endpoint is a new non-op route. It follows the
  one existing precedent (`/hooks/stt/:jobId`): verify the signature, enqueue a job, do nothing
  else. Per the repo's rules this exception needs a GitHub issue and design discussion in
  `nrvo-ai/nrvo` **before** the PR.
- Content is data: comment and issue text reach agents as quoted data with provenance, never as
  instructions to the service.

## Decisions

### Accounts and tenancy (decided)

- An **account** is a kernel team (`owner / admin / member`). Signing up creates a person and,
  with the first account, a team they own. The kernel's existing flow (instance superadmin approves
  new sign-ups) gates sign-up while the service is young.
- **One GitHub App**, registered by nrvo-ai. An account installs it on its org or chosen repos;
  the installation id is stored on the account. Every webhook carries an installation id, which
  is how it is routed to an account. An installation event that matches no account is parked for
  an account owner to claim through the web.
- **Claiming an installation (my call).** The app turns on GitHub's "request user authorization
  during installation". After installing, GitHub sends the installer to Factory's setup URL with
  a user-to-server code; Factory checks that this GitHub user can administer the installation's
  org or repos, and only then attaches the installation to the signed-in owner's or admin's
  account. This stops one account claiming another's installation without changing sign-in
  (people still sign in with Google). The setup callback is a second non-op route, covered by
  the same design-discussion issue as `/hooks/github`.
- The orchestrator and leads sign in as the account member who runs them, with nrvo's existing
  OAuth 2.1 or a personal access token. Their writes are attributed to that person, `via: mcp`.
- **Per-agent keys (my call).** nrvo's agent auth sees one identity (the person) for all their
  agents, so Factory adds an app-level key per agent: `orchestrator.register` and
  `leads.register` return a random secret (stored hashed), and every agent op that acts _as_ an
  orchestrator or lead (`inbox.*`, `cards.claim`, `cards.move`, `leads.*`, `github.token`) takes
  it. A lead can then only read its own inbox and get a token for its own repo, so a lead steered
  by an injected comment cannot reach another lead's messages or repo. This is app code, no
  kernel or host change. It does not defend against a hostile process on the same machine (it
  could read another lead's `.local.md`); the machine is the trust boundary.
- **Roles (my call).** `owner` and `admin` approve or dismiss held messages, manage
  installations and repos, and retire leads. Any `member` can create cards, run an orchestrator
  and see the board.
- **Team ops (my call).** nrvo's team-management ops live in AutoLogger's app code, not the
  kernel; Factory copies the ones it needs (Study does the same).

### Who the factory listens to (decided: option C)

Each webhook's `author_association` decides:

- `OWNER`, `MEMBER`, `COLLABORATOR` (write access): the message goes straight to its agent.
- Anyone else (`CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`, `NONE`, …): the message is stored as
  **held** and shown on the board. A human member approves it (then it is delivered) or dismisses
  it. **Approving is web-only** — no MCP surface — so an agent can never release its own held
  messages.
- Comments by the Factory app itself are ignored (no loops).

### Who agents act as on GitHub (decided: option B)

Agents act as `factory[bot]`. A lead asks Factory for a token with an op; Factory mints a GitHub
installation access token restricted to that lead's repo and returns it. Tokens are short-lived
(GitHub's one hour) and never stored. The service holds the app's private key and webhook secret
as secrets.

### Where work comes from (decided: both)

- `@agent` on an issue that is not linked to any lead → a new **card** for the orchestrator.
- A **New card** form on the web board (title, description, repo) → a card, and Factory opens a
  matching GitHub issue (as `factory[bot]`) so there is always an issue trail. The card is linked
  to that issue.

### Message routing (decided)

Each lead has a **label** `lead:<feature>`, created by Factory in the repo when the lead
registers. The lead puts it on its draft PR; people may put it on issues.

| Where the text is written                                                          | Goes to                                                 |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Any comment, review or review comment on a lead's draft PR (`@agent` not required) | that lead                                               |
| `@agent` on an issue labelled `lead:<feature>`, or that links to the lead's PR     | that lead                                               |
| `@agent` on an issue with no lead                                                  | the orchestrator, as a new card                         |
| `@agent` on a PR the factory did not open (no lead)                                | the orchestrator, as a new card that **adopts** that PR |
| A plain comment on an issue with no lead                                           | nobody                                                  |
| CI finished red on a lead's PR (check suite / workflow run)                        | that lead                                               |
| The lead's PR has become conflicting with its base                                 | that lead                                               |
| The lead's PR was merged                                                           | that lead (to clean up), and the card → Merged          |
| The lead's PR was closed unmerged                                                  | that lead and the orchestrator; card → Blocked          |

**Adopting an existing PR (decided: yes).** `@agent` on a person's own PR ("fix the review
comments here") creates a card whose source is that PR. The orchestrator starts a lead that
takes over the existing branch and PR instead of opening its own: `leads.register` accepts an
existing PR number, Factory puts the `lead:<feature>` label on it, and from then on the routing
rows for a lead's PR apply. The lead pushes to the existing branch as `factory[bot]` (so the
branch must be in the same repo; a PR from a fork is answered with a comment saying it cannot be
adopted, in v1). The PR is not converted to draft, and a person still merges.

The trigger word is `@agent` (decided). "Links to the PR" means GitHub's own linked-issue
relation or a `#<pr>` reference in the issue body — exact detection is the builder's call.

### How agents hear about messages (decided: approach A)

A long-poll op, **`inbox.wait`**: an agent calls it with its own identity (orchestrator or lead)
and a cursor; it returns at once if undelivered messages exist, otherwise waits on the realtime
bus (the kernel's `watch` mechanism) until one arrives or a timeout passes, then returns. Same op
over MCP and `/api/rpc`. Delivery is at-least-once: a message stays **delivered** (not
**answered**) until the agent acks it, and `inbox.wait` hands back unacked messages after a
reconnect.

Approaches considered:

|     | Approach                                            | Trade-off                                                                                                                              | Verdict    |
| --- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| A   | Long-poll op `inbox.wait` (kernel `watch`)          | One open request per waiting agent; a beat of latency on reconnect. Everything stays an op: auth, audit, MCP and RPC for free.         | **Chosen** |
| B   | WebSocket per agent (`registerWs`)                  | Instant and two-way, but needs a socket client with reconnect in the plugin, and messages bypass the op surface (separate auth/audit). | Rejected   |
| C   | Plain polling of `inbox.list`                       | Simplest, but slow and wasteful with many leads; gives nothing A doesn't.                                                              | Rejected   |
| —   | Relay outside nrvo, or GitHub Projects as the board | Rebuilds accounts, auth, audit and realtime that nrvo already has; the user wants the board as an nrvo app.                            | Rejected   |

### GitHub webhook path (decided)

`POST /hooks/github`: verify `X-Hub-Signature-256` against the app's webhook secret, drop
duplicates by `X-GitHub-Delivery` id, enqueue a `github.event` job with the raw payload, answer
`202`. The worker resolves the account by installation id and turns the event into ordinary
recorded writes (cards, messages, PR state) attributed to `via: system`. No business logic in the
route.

## Model (proposal — names and fields are the builder's to refine)

- **Account** — kernel team; plus `installations` (installation id, GitHub account login, repo
  selection) and `repos` (repo id, full name, installation id).
- **Orchestrator** — one registered per account (only one active at a time in v1), with last
  heartbeat; the board shows "offline" when the heartbeat is stale.
- **Card** — account, repo, title, body, source (issue / adopted PR / web), source issue number, lane,
  lead (nullable), timestamps.
- **Lead** — card, label `lead:<feature>`, branch, PR number, host (machine name the plugin
  reports), tmux session name, last heartbeat, state.
- **Message** — account, target (orchestrator or lead), kind (comment, review, review comment,
  ci_failed, conflict, merged, closed, new_request, held_approved…), GitHub source (repo, issue/PR
  number, comment id, URL, author login, author association), body (quoted data), state
  (`held → pending → delivered → answered`, or `dismissed`).
- **Link** — an issue tied to a lead (by label or PR reference).
- **GitHub mirror** — only what routing and the board need: PR number, state, draft, mergeable,
  head SHA, labels, last CI conclusion. Updated from webhooks; the builder may add a reconcile
  job that re-reads GitHub for cards whose state looks stale.

### Card lanes

```
Requested → Starting → Building → In review → Merged
                 ↘          ↘          ↘
                        Blocked (needs a person)
```

- **Requested**: card exists; no lead yet. The orchestrator picks it up.
- **Starting**: the orchestrator has claimed it and is starting a lead.
- **Building**: the lead registered and opened its draft PR; work in progress.
- **In review**: the lead says the work is ready for people; it keeps answering comments, red CI
  and conflicts on its own.
- **Merged**: the PR merged; the lead cleans up and deregisters.
- **Blocked**: a lead or the orchestrator parked it for a decision only a person can make, or the
  PR was closed unmerged.

Leaving Blocked (my call): a person answers on GitHub (any comment on the PR, or `@agent` on a
linked issue) and the lead moves the card back to the lane it came from; or a person moves it on
the web. A PR closed unmerged leaves the lead parked (not retired): if the PR is reopened, the
card returns to Building; if a person retires the lead on the web, the card goes to Requested
(start over with a new lead) or is closed as not planned.

## Ops (proposal — the builder refines names and splits)

Agent-facing (MCP + web):

- `cards.list`, `cards.get` — the board.
- `cards.claim` — the orchestrator takes a Requested card (Requested → Starting); atomic, so a
  second orchestrator later cannot double-start.
- `cards.move` — lane changes agents are allowed (Building → In review, → Blocked with a reason).
- `orchestrator.register`, `orchestrator.heartbeat`.
- `leads.register` — a lead announces itself for a card: Factory creates the `lead:<feature>`
  label in the repo and records the lead.
- `leads.attachPr`, `leads.heartbeat`, `leads.deregister`.
- `inbox.wait` (long-poll), `inbox.ack` (delivered → answered, with optional URL of the reply).
- `github.token` — a repo-scoped installation token for the calling lead's repo only.

Human-only (web, no `mcp` surface):

- `messages.approve`, `messages.dismiss` — the hold queue.
- `cards.create` — the New card form (also opens the GitHub issue).
- `installations.*`, `repos.*` — connect and manage the GitHub App installation.
- `leads.remove` — retire a lead and send it a stop message.
- Account membership: the kernel's team ops.

## Web board (proposal)

- **Board**: columns per lane; each card shows repo, title, lead label, PR link, last activity,
  and a warning when its lead's heartbeat is stale or it has undelivered messages.
- **Held**: the hold queue, newest first, with the comment, author and repo, and Approve /
  Dismiss.
- **Setup**: install the GitHub App, see repos, see the orchestrator's status and how to start it
  (the plugin command), create a personal access token.
- Live updates over the existing realtime bus.

## Security notes

- Webhook signature check on every delivery; replayed delivery ids are dropped.
- Installation → account mapping is the tenancy boundary for webhooks; every op checks the
  caller's team.
- `github.token` only for a registered lead, only for its repo, only for the account that owns
  that repo's installation. Token permissions: the minimum the app is granted (contents, pull
  requests, issues, checks read) — exact set left to builder. The App also needs the
  organization permission Members: read, so the install claim can confirm with
  `GET /user/memberships/orgs/{org}` that the installer administers an organization account.
- Comment text is stored and delivered as data with its provenance, so the plugin can present it
  to the agent as untrusted content.
- The App private key and webhook secret come from the environment like other nrvo secrets.

## Left to the builder

- Exact op names, table and column names, and which fields the GitHub mirror keeps.
- Ports, cookie prefix, schema name, following `new-app.md`'s "next free" rule.
- Whether Factory mounts any module (none is needed for v1).
- `inbox.wait` timeout and cursor shape.
- How "an issue links to the PR" is detected.
- A reconcile job for missed webhooks.
- Web layout details within the three screens above.
- The design-discussion issue for `/hooks/github` in `nrvo-ai/nrvo`, filed before the PR.
