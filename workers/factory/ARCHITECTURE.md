# Factory architecture

Factory is the third app on Nrvo. It holds the durable state of an agent factory (cards, leads,
messages), receives GitHub's webhooks, routes each message to the right agent and issues the
GitHub tokens agents act with. It never runs an agent or calls an LLM. Design:
the spec "Factory: the board service and GitHub App" (2026-12-12, agent-coordination repository); running and deploying it: [README.md](README.md).

```
GitHub ── POST /hooks/github ──► verify, store in the account object, start a GitHubEventFlow
                                         │ Workflow (waits for the claim; applies in the team object)
                                         ▼
                      cards / messages / pulls (recorded writes, via: system)
                                         │
 web board (polls 5 s) ◄── ops ──────────┤────────► MCP: orchestrator and lead agents
                                                    inbox.wait long-poll, github.token
```

## Layout

- `src/index.ts`: the Worker (a thin router); `src/objects/`: the account object (identity,
  installations, install states, webhook deliveries) and one team object per team (repos, cards,
  leads, messages, pulls, issue links, orchestrators and the team's change log), on SQLite
  (`src/schema/`, migrations in `drizzle/`).
- `src/ops/`: every capability, one op each, authorized inside `run`.
- `src/github/`: the webhook route, signature check, the router (`route.ts`: event to
  actions), `apply.ts` (the internal ops `github.event` and `github.prCheck`: actions to writes in
  a team object, as the system), the GitHub API client and the setup route.
- `src/flows/`: the Workflows `GitHubEventFlow` (one per delivery, instance id = delivery id) and
  `PrCheckFlow` (a delayed PR check). `src/ops/dev.ts`: `dev.seed`, a demo board on dev servers.
- `web/` (page: `index.html`): Board and Setup screens on `@nrvo/ui`, served as the Worker's
  static assets.

## Decisions

- **Accounts are kernel teams.** Each user gets a hidden personal team at sign-up; shared teams are
  created on the web. Installations belong to a team once claimed. `owner`/`admin` map to scope
  level `manage`, `member` to `write`; missing access answers `not_found`.
- **Two non-op routes**, the only ones the app adds: `POST /hooks/github` (verify
  `X-Hub-Signature-256`, drop what the lockdown lists don't allow, store the payload, start the
  delivery's Workflow and answer 202; a repeated delivery id answers 200 and starts nothing) and
  `GET /github/setup` (finish an installation claim). Neither holds business logic. Both follow
  `/hooks/stt/:jobId`, and both are listed in the root `ARCHITECTURE.md` and `CLAUDE.md`.
- **The claim is bound to a person.** Starting an install (or a connect, for an installation that
  already exists) stores a single-use state naming the person and team; the setup route needs that
  person's session, and GitHub's OAuth code proves they can administer the installation. A connect
  comes back without an installation id: the route lists the person's own installations of the App
  and keeps those they administer that no team has claimed, so nothing about other accounts is
  shown. A webhook for an unclaimed installation waits (its Workflow, up to 7 days from the delivery,
  looking the claim up again every hour in case its wake-up was lost) and is applied
  once the claim wakes it.
- **Who is listened to.** `author_association` OWNER, MEMBER or COLLABORATOR is delivered. GitHub
  reports a private member of an organization as CONTRIBUTOR or NONE on a public repo, so for an
  organization's installation the event's apply asks GitHub (Members: read) whether such a person is a
  member, and delivers a member's request too. Anyone else's text is dropped (no card, no message;
  the Workflow forgets the payload); what reports on a PR (merged, closed, CI, conflicts) still
  reaches its lead. The app's own comments are ignored.
- **Locked down while Factory is tested.** `FACTORY_GITHUB_ACCOUNTS` and `FACTORY_GITHUB_USERS`
  (required in production; `*` opens up) are checked at the webhook before anything is stored: a
  delivery from another installation account, or sent by anyone else (Factory's own App and CI
  results pass, a CI result trimmed to what routing reads), is answered 202 and leaves nothing.
  Another account's installation can't be claimed.
- **Per-agent keys.** Nrvo sees one identity per person, so each orchestrator and lead has its own
  key (stored hashed, shown once) that every agent op takes. A lead can read only its inbox and mint
  a token only for its own repo, and only while its team's installation still holds that repo and
  is not suspended. Keys work only for the person who registered them. The key does not defend
  against another process on the same machine, which can read it.
- **Delivery is at-least-once.** `inbox.wait` returns pending and delivered-but-unacked messages and
  otherwise waits on the realtime bus; `inbox.ack` marks answered. A missed message stays visible.
- **Agents act as the bot, only on guarded repos.** `github.token` mints a one-hour installation
  token restricted to the lead's repo; it is never stored or logged. It first checks that a ruleset
  on the repo's default branch requires an approving review of the most recent push that the App
  can't bypass (rulesets only: classic protection needs a broader App permission), and refuses
  with `forbidden` and the reason otherwise; "can't tell" counts as unprotected. Answers are
  cached per isolate for a minute (10 s when GitHub erred).
- **Content is data.** Comment and issue text is stored and returned verbatim with its author and
  association, and the service never interprets it.
- **Humans decide:** creating cards, moving a card by hand
  (`cards.setLane`), claiming installations, retiring leads and changing team membership have no
  MCP surface. No op merges a PR or marks one ready.

## Deliberately left out of the first version

- Slimming `nrvo-dev` (project 3). The orchestrator plugin and lead lifecycles (project 2) are the
  `agent-factory` plugin, now in this repo at `packages/skills/factory/`.
- A public GitHub App and open sign-up. The deployment is one open-compute instance (README.md).
- A live socket: the board polls every 5 seconds.
- GitHub Enterprise Server, GitLab and other forges; billing and quotas.
- A module mount: Factory uses only the kernel and host.
