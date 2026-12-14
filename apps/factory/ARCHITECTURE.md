# Factory architecture

Factory is the third app on Nrvo. It holds the durable state of an agent factory (cards, leads,
messages), receives GitHub's webhooks, routes each message to the right agent and issues the
GitHub tokens agents act with. It never runs an agent or calls an LLM. Design:
the spec "Factory: the board service and GitHub App" (2026-12-12, agent-coordination repository); running it: [docs/factory.md](docs/factory.md).

```
GitHub ── POST /hooks/github ──► verify, dedupe, queue a github_event job
                                         │ worker
                                         ▼
                      cards / messages / pulls (recorded writes, via: system)
                                         │
 web board (polls 5 s) ◄── ops ──────────┤────────► MCP: orchestrator and lead agents
                                                    inbox.wait long-poll, github.token
```

## Layout

- `server/src/schema.ts`: Postgres schema `factory` (installations, repos, cards, leads, messages,
  pulls, issue links, orchestrators, install states, webhook deliveries); kernel tables in `kernel`.
- `server/src/ops/`: every capability, one op each, authorized inside `run`.
- `server/src/github/`: the webhook route, signature check, the router (`route.ts`: event to
  actions), `apply.ts` (actions to writes), the GitHub API client and the setup route.
- `server/src/worker.ts`: runs `github_event` and `pr_check` jobs. `server/src/seed.ts`: dev data.
- `web/`: Board and Setup screens on `@nrvo/ui`.

## Decisions

- **Accounts are kernel teams.** Each user gets a hidden personal team at sign-up; shared teams are
  created on the web. Installations belong to a team once claimed. `owner`/`admin` map to scope
  level `manage`, `member` to `write`; missing access answers `not_found`.
- **Two non-op routes**, the only ones the app adds: `POST /hooks/github` (verify
  `X-Hub-Signature-256`, drop a repeated delivery id, queue the payload, answer 202) and
  `GET /github/setup` (finish an installation claim). Neither holds business logic. Both follow
  `/hooks/stt/:jobId`, and both are listed in the root `ARCHITECTURE.md` and `CLAUDE.md`.
- **The claim is bound to a person.** Starting an install stores a single-use state naming the
  person and team; the setup route needs that person's session, and GitHub's OAuth code proves they
  can administer the installation. A webhook for an unclaimed installation is parked.
- **Allowlists at the door.** `acceptDelivery` in `github/webhook.ts` drops a delivery from an
  installation account off `FACTORY_GITHUB_ACCOUNTS` (looked up from the stored installation:
  most deliveries carry only its id), or a sender off `FACTORY_GITHUB_USERS` (Factory's own App,
  installation events and `check_suite`, stored trimmed, excepted), before anything is stored; `github/setup.ts`
  refuses claims on other accounts. `*` lifts a list.
- **Who is listened to.** `author_association` OWNER, MEMBER or COLLABORATOR is delivered. GitHub
  reports a private member of an organization as CONTRIBUTOR or NONE on a public repo, so for an
  organization's installation the worker asks GitHub (Members: read) whether such a person is a
  member, and delivers a member's request too. Anyone else's text is dropped: the webhook queues
  every delivery as a job, and when the worker skips an untrusted author it cuts that job's payload
  down to `{ event, deliveryId }`, so none of their text is kept. The app's own comments are
  ignored.
- **Protected repos only.** `github.token` mints a token only for a repo whose default branch has a
  ruleset that requires approval of the most recent push and that the
  App cannot bypass (checked with GitHub, cached a minute).
- **Per-agent keys.** Nrvo sees one identity per person, so each orchestrator and lead has its own
  key (stored hashed, shown once) that every agent op takes. A lead can read only its inbox and mint
  a token only for its own repo, and only while its team's installation still holds that repo and
  is not suspended. Keys work only for the person who registered them. The key does not defend
  against another process on the same machine, which can read it.
- **Delivery is at-least-once.** `inbox.wait` returns pending and delivered-but-unacked messages and
  otherwise waits on the realtime bus; `inbox.ack` marks answered. A missed message stays visible.
- **Agents act as the bot.** `github.token` mints a one-hour installation token restricted to the
  lead's repo; it is never stored or logged.
- **Content is data.** Comment and issue text is stored and returned verbatim with its author and
  association, and the service never interprets it.
- **Humans decide:** creating cards, moving a card by hand
  (`cards.setLane`), claiming installations, retiring leads and changing team membership have no
  MCP surface. No op merges a PR or marks one ready.

## Deliberately left out of the first version

- The orchestrator plugin and lead lifecycles (project 2, `agent-factory`), and slimming `nrvo-dev`
  (project 3).
- A public GitHub App, open sign-up and a production deployment: no `compose.yaml` for this app.
- A live socket: the board polls every 5 seconds.
- GitHub Enterprise Server, GitLab and other forges; billing and quotas.
- A module mount: Factory uses only the kernel and host.
