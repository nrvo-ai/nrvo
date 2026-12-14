# Running Factory

Factory is the board service for an agent factory: GitHub issues and pull requests become cards,
comments reach the right agent, and agents act on GitHub as a bot. This page is for running it on
your machine. The design is the spec "Factory: the board service and GitHub App" (2026-12-12, in
the agent-coordination repository); how the code is laid out is [../ARCHITECTURE.md](../ARCHITECTURE.md).

The agents come from the `agent-factory` Claude Code plugin (nrvo-ai/agent-factory): a long-running
orchestrator session that claims cards and starts a lead per card. Without it you can drive the ops
by hand (`orchestrator_register`, `cards_claim`, `leads_register`, `inbox_wait`) from any MCP
client. Running Factory in production: [deploy.md](deploy.md).

## Start it

```bash
docker compose -f compose.factory.yaml up -d      # Postgres on 127.0.0.1:54349
cp .env.example .env.factory                       # then set the FACTORY_* lines (below)
npm install
npm run dev -w @nrvo/factory-server                # API :8791, applies migrations
npm run dev:worker -w @nrvo/factory-server         # processes GitHub deliveries
npm run dev -w @nrvo/factory-web                   # web :5184
npm run seed -w @nrvo/factory-server -- --email you@example.com   # optional demo board
```

Open http://localhost:5184. The board polls every 5 seconds; there is no socket. Vite proxies
`/api`, `/auth`, `/oauth`, `/mcp`, `/github` and `/hooks` to the API, so the browser stays on one
origin. With `DEV_LOGIN=1` the sign-in page offers a dev login; otherwise set `GOOGLE_CLIENT_ID`
and `GOOGLE_CLIENT_SECRET`. New accounts wait for a superadmin (`SUPERADMIN_EMAILS`) unless
`FACTORY_REQUIRE_APPROVAL=0`.

The seed creates a team "Factory dev" owned by that email: a fake claimed installation and repo,
one card in each lane (two with leads), with no messages. Run it as often as you like; it only
adds what is missing. Its leads have keys nobody holds, so no agent can act as them. The seed is
single-team: its installation, repo and cards have fixed ids, so seeding a second email gives that
person an empty "Factory dev" team. Seed one person per database.

## Settings

All in `.env.factory` at the repo root (see `.env.example`).

| Variable                                            | What                                                                                                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FACTORY_DATABASE_URL`                              | Required. Factory's own database (never `DATABASE_URL`, which is AutoLogger's).                                                                         |
| `FACTORY_PORT`                                      | API port, default 8791.                                                                                                                                 |
| `FACTORY_PUBLIC_URL`                                | The origin people use: sign-in redirects, OAuth issuer, MCP. Default http://localhost:5184 in dev.                                                      |
| `FACTORY_REQUIRE_APPROVAL`                          | `0` opens sign-up; default 1.                                                                                                                           |
| `FACTORY_GITHUB_ACCOUNTS`                           | Installation accounts Factory accepts (comma list, or `*`). Required in production; unset means `*` in dev.                                             |
| `FACTORY_GITHUB_USERS`                              | GitHub logins whose deliveries Factory accepts besides its own App and CI results (comma list, or `*`). Required in production; unset means `*` in dev. |
| `FACTORY_WORKER_CONCURRENCY`                        | Jobs the worker runs at once, default 2.                                                                                                                |
| `GITHUB_APP_ID`                                     | The GitHub App's id.                                                                                                                                    |
| `GITHUB_APP_SLUG`                                   | Required: the name in `github.com/apps/<slug>`. Installs start from it and the App's own comments (`<slug>[bot]`) are recognised by it.                 |
| `GITHUB_APP_PRIVATE_KEY_PATH`                       | Path to the App's private key (`.pem`). Never commit it.                                                                                                |
| `GITHUB_WEBHOOK_SECRET`                             | The secret you set on the App; every delivery is checked against it.                                                                                    |
| `GITHUB_APP_CLIENT_ID` / `GITHUB_APP_CLIENT_SECRET` | The App's OAuth credentials, used to check who finishes an install.                                                                                     |
| `GITHUB_API_URL`                                    | Default https://api.github.com.                                                                                                                         |

Without the App id, slug, key and webhook secret the service still runs (the board, seed and ops
work); GitHub features report that GitHub is not configured.

## Register a GitHub App for development

Register a separate App for your machine (a private one, under your user or an organization you
own): Settings, Developer settings, GitHub Apps, New GitHub App.

- **Webhook URL**: your forwarder's public URL plus `/hooks/github` (next section). **Webhook
  secret**: any random string; put the same in `GITHUB_WEBHOOK_SECRET`.
- **Setup URL**: `<public>/github/setup`, where `<public>` is `FACTORY_PUBLIC_URL`
  (http://localhost:5184 in dev; the Vite proxy forwards it to the API). Turn on **Request user
  authorization (OAuth) during installation**, and set the App's **Callback URL** to the same
  `<public>/github/setup`. GitHub then sends the installer back with a one-time code, and Factory
  uses it to confirm that this GitHub user can administer the installation. With that option on,
  GitHub sends the installer to the **Callback URL** (not the Setup URL), so the Callback URL must
  be `<public>/github/setup`. Before relying on it, install once on your dev App and check that the
  redirect still carries Factory's `state` parameter: the claim is refused without it.
- **Repository permissions**: Contents read and write, Pull requests read and write, Issues read
  and write, Checks read, Metadata read.
- **Organization permissions**: Members read. The claim calls `GET /user/memberships/orgs/{org}`
  with the installer's token to confirm they administer an organization account; without it an
  organization install cannot be claimed.
- **Subscribe to events**: Issues, Issue comment, Pull request, Pull request review, Pull request
  review comment, Check suite, Push, Installation, Installation repositories (the last two arrive
  without a subscription but list them anyway).
- Make it private ("Only on this account"). Generate a private key and save the `.pem`; copy the
  App id, slug, client id and a new client secret into `.env.factory`.

## Forward webhooks to your machine

GitHub cannot reach localhost, so forward deliveries to the API (port 8791, not the web port):

```bash
# with the GitHub CLI's extension (webhooks for a repository you admin; not for App webhooks)
gh webhook forward --repo you/some-repo --events=issues,issue_comment,pull_request \
  --url=http://localhost:8791/hooks/github --secret "$GITHUB_WEBHOOK_SECRET"
```

`gh webhook forward` is for repository webhooks. A GitHub App's own deliveries come through a
relay: create a channel at https://smee.io, set the App's Webhook URL to the channel, and run

```bash
npx smee-client --url https://smee.io/<channel> --target http://localhost:8791/hooks/github
```

Keep the secret the same on GitHub and in `.env.factory`: the route rejects anything whose
`X-Hub-Signature-256` does not match, answers `202` for a good delivery and drops repeats of the
same `X-GitHub-Delivery`. Check what GitHub sent under the App's Advanced tab (Recent deliveries)
and redeliver from there.

## Install the App and claim it

1. Sign in, open Setup, pick a team, and choose Install. Factory sends you to
   `github.com/apps/<slug>/installations/new` with a one-time state.
2. Choose the account and repositories. GitHub returns you to `<public>/github/setup`.
3. That route is bound to your session: the person who started the install must be signed in on the
   same browser. It checks the code with GitHub, then attaches the installation to the team that
   started it. A different signed-in person, an expired state or a non-admin on GitHub gets a
   refusal on the Setup screen, and nothing is attached.

An installation event for an account that no team has claimed is parked until an owner or admin
claims it from Setup.

## Who may do what

- Setup lists the team's members and invites. Owners and admins invite by email, change a member
  between admin and member, and remove members (only the owner changes or removes admins). An
  invite does not let in an account still waiting for a superadmin's approval.
- On the board, owners and admins can move any card to Requested, Building, In review, Blocked or
  Closed (`cards.setLane`), and retire a card's lead, sending the card back to Requested or closing
  it. A merged or closed card cannot go back to Requested by retiring its lead.
- Undo (`changes.revert`) restores cards and messages. Lead, installation and orchestrator changes
  cannot be undone, and a change GitHub or the service made needs an owner or admin.

- Owners and admins (kernel team roles) claim installations and
  retire leads. Members create cards and run an orchestrator, and see the board.
- **The allowlists come first.** The webhook drops, before storing anything, a delivery from an
  installation account not on `FACTORY_GITHUB_ACCOUNTS` (the account comes from the installation
  Factory recorded; an unknown installation is dropped), or sent by anyone not on
  `FACTORY_GITHUB_USERS` other than Factory's own App (`<slug>[bot]`). Two kinds pass whoever sent
  them: installation events (so a suspend or uninstall is never missed) and CI results
  (`check_suite`), which are stored trimmed to what routing reads, without the commit message or
  its author. Setup refuses to claim an installation on any other account. `*` lifts either list;
  the checks below then decide.
- A message from an `OWNER`, `MEMBER` or `COLLABORATOR` goes straight to its agent. So does one from
  a member of the organization the App is installed on whose membership is private: GitHub reports
  them as a contributor on a public repo, so Factory asks GitHub whether they are a member. Anyone
  else's text is **dropped**: Factory keeps nothing from them (once the worker skips the queued
  delivery, its job keeps only the event name and delivery id), so nothing waits for approval.
- **Protect each repository.** `github.token` hands a lead a token only for a repository whose
  default branch has a ruleset requiring at least one approving review that the App cannot bypass,
  and that requires approval of the most recent push, so a person always reviews what an agent
  pushes (the App can't approve its own push). Setup shows each repository's protection state: protected,
  unprotected (with the reason) or unknown (GitHub could not be asked; tokens are refused until it
  can).
- The trigger word is `@agent` (any case, whole word).

## Known limits

- **Card text can still be an outsider's.** When a member's `@agent` on an outsider's issue makes a
  card, its title and body are the outsider's words. Agents treat every card title, card body and message as data.
- **`@agent` in the body of a newly opened pull request is not routed.** Ask in a comment on the
  pull request instead.
- **Events between install and claim are skipped.** Deliveries for an installation no team has
  claimed yet are dropped (only installation events are kept); re-mention `@agent` after claiming.
- **Other bots' comments on a lead's pull request are dropped.** Their author association is not
  OWNER, MEMBER or COLLABORATOR.
- **The orchestrator cannot reply on GitHub yet.** `github.token` is for leads, so a `[fork]`
  request (an `@agent` on a pull request from a fork, which Factory cannot adopt) or a mention on a
  card that has no lead yet cannot be answered on GitHub by the orchestrator (nrvo-ai/nrvo#627).

## Agents

An agent connects over MCP at `/mcp` (OAuth 2.1 or a personal access token from Setup) as the
person who runs it, and adds a per-agent key: `orchestrator_register` and `leads_register` return
one, shown once. See `FACTORY_INSTRUCTIONS` in `server/src/mcp.ts`, which is what the agent reads.

## Tests

```bash
export TEST_DATABASE_URL=postgres://autologger:autologger@localhost:54349/autologger_test
npm test -w @nrvo/factory-server      # creates a sibling <name>_factory database
npm run typecheck -w @nrvo/factory-server -w @nrvo/factory-web
```

## Docker image

`docker build -f apps/factory/Dockerfile -t nrvo-factory .` from the repository root builds the web
app and an image that serves it with the API on 8791 (`/healthz`). The worker is the same image
with `node src/worker.ts`. The production stack around it is in [deploy.md](deploy.md).
