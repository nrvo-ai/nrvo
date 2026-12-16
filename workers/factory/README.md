# Factory

A board service for an agent factory, built on the Nrvo kernel and host. GitHub issues and pull
requests become cards on a web board; a comment that mentions `@agent` (or any comment on a lead's
PR) reaches the right agent through a long-poll inbox; outsiders' text is dropped; agents act on
GitHub as a bot with short-lived tokens scoped to one repo, and only on repos a person guards.

Factory is one Worker (`cloudflare.config.ts`): a router, an account object (identity, sign-in,
OAuth, tokens, installations, webhook deliveries), one SQLite Durable Object per team, two
Workflows for GitHub's events, and the web app as its static assets. It is deployed to
open-compute (`ocd`) and runs on Cloudflare too. How it fits together:
[ARCHITECTURE.md](ARCHITECTURE.md). Rules for agents working on it: [CLAUDE.md](CLAUDE.md).

The agents come from the `agent-factory` Claude Code plugin (`claude plugin install agent-factory@nrvo`;
its source is `packages/skills/factory/` in this repo): a long-running orchestrator program
(`npm run factory -- start` from the repo root, or the plugin's `scripts/factory.mjs`) that
claims cards and starts a lead per card, a Claude Code session each. Without it you can drive the ops
by hand (`orchestrator_register`, `cards_claim`, `leads_register`, `inbox_wait`) from any MCP client.

## Develop

```bash
npm install
DEV_LOGIN=1 npm run dev -w @nrvo/factory   # cf dev: the Worker and web app on http://localhost:5184
npm test -w @nrvo/factory                  # the Worker's tests (Workers pool, fresh objects per test)
npm run typecheck -w @nrvo/factory         # generates .cloudflare/types, then tsc (Worker and web)
npm run build -w @nrvo/factory             # cf build --mode production → .cloudflare/output
```

`cf dev` reads the settings below from the environment (text bindings). Secrets are optional: put
the ones you want in `workers/factory/.dev.vars` (git-ignored), for example
`GITHUB_WEBHOOK_SECRET=dev`. The board polls every 5 seconds; there is no socket.

## Settings

Text settings are read from the environment **when the Worker is built** (`npm run build`) and
baked into the build; change one by building and deploying again. Secrets are set at deploy.

| Setting                    | Kind   | What                                                                                                                                                                                                                                                        |
| -------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FACTORY_PUBLIC_URL`       | text   | **Required** for every deploy: the origin people use (sign-in redirects, OAuth issuer, MCP resource), no trailing slash. In production every request fails without it.                                                                                      |
| `FACTORY_NODE_ENV`         | text   | The Worker's `NODE_ENV`. Default `production` for `cf build --mode production`, `development` under `cf dev`. Production turns the dev sign-in off and makes cookies secure.                                                                                |
| `DEV_LOGIN`                | text   | `1`: the email-only dev sign-in and `dev.seed`. Never in production, and only when the public URL is localhost, 127.0.0.1 or a name under `.localhost`.                                                                                                     |
| `SUPERADMIN_EMAILS`        | text   | Comma-separated emails that become superadmins on sign-in (the first account ever is one too).                                                                                                                                                              |
| `FACTORY_REQUIRE_APPROVAL` | text   | `0` opens sign-up; by default new accounts wait for a superadmin.                                                                                                                                                                                           |
| `GOOGLE_CLIENT_ID`         | text   | Google sign-in, with `GOOGLE_CLIENT_SECRET`.                                                                                                                                                                                                                |
| `GITHUB_APP_ID`            | text   | The GitHub App's id.                                                                                                                                                                                                                                        |
| `GITHUB_APP_SLUG`          | text   | The name in `github.com/apps/<slug>`. Installs start from it and the App's own comments (`<slug>[bot]`) are recognised by it.                                                                                                                               |
| `FACTORY_GITHUB_ACCOUNTS`  | text   | **Required in production**: the installation account logins Factory accepts, comma-separated (any case), or `*` for any. Deliveries from other accounts are dropped unstored and their installations can't be claimed. Unset outside production means `*`.  |
| `FACTORY_GITHUB_USERS`     | text   | **Required in production**: the GitHub logins whose deliveries Factory accepts, besides its own App and CI results, or `*` for any. Unset outside production means `*`. In production every request fails without either list.                              |
| `GITHUB_APP_CLIENT_ID`     | text   | The App's OAuth client id, used to check who finishes an install.                                                                                                                                                                                           |
| `GITHUB_API_URL`           | text   | Default `https://api.github.com`.                                                                                                                                                                                                                           |
| `POSTHOG_HOST`             | text   | PostHog capture host. Default `https://us.i.posthog.com`.                                                                                                                                                                                                   |
| `POSTHOG_KEY`              | secret | PostHog project key. Without it nothing is sent, the web app loads no PostHog and `/api/capabilities` reports `posthog: null`. Events: `op_ran` per op and `$exception`; session replay is off. Ops run by the system (webhook Workflows) are not reported. |
| `GOOGLE_CLIENT_SECRET`     | secret | Google sign-in's client secret.                                                                                                                                                                                                                             |
| `GITHUB_APP_PRIVATE_KEY`   | secret | The App's private key (the PEM text).                                                                                                                                                                                                                       |
| `GITHUB_WEBHOOK_SECRET`    | secret | The secret set on the App; every delivery to `/hooks/github` is checked against it (without it the route answers 503).                                                                                                                                      |
| `GITHUB_APP_CLIENT_SECRET` | secret | The App's OAuth client secret.                                                                                                                                                                                                                              |

Without the App id, slug, key and webhook secret the service still runs (the board, `dev.seed` and
the ops work); GitHub features report that GitHub is not configured.

## Deploy to open-compute

The deploy target is the system-scope open-compute daemon (`http://127.0.0.1:8787`). open-compute
serves the Worker at `http://factory.<account-id>.localhost:8787`, where the account id is the
instance id (`ocd --system instances`; the first deploy also prints the URL). Build with that
origin, then deploy the build:

```bash
URL=http://factory.<account-id>.localhost:8787
# A dev instance with the dev sign-in (drop the first two variables for a real deployment):
FACTORY_NODE_ENV=development DEV_LOGIN=1 FACTORY_REQUIRE_APPROVAL=0 FACTORY_PUBLIC_URL=$URL \
  npm run build -w @nrvo/factory
# A production build also needs the lockdown lists (`*` opens Factory up), for example:
#   FACTORY_GITHUB_ACCOUNTS=nrvo-ai FACTORY_GITHUB_USERS=kwcantrell
npm run deploy -w @nrvo/factory -- --secrets-file /secure/factory-secrets.json
```

`npm run deploy` is `ocd cf --system deploy --prebuilt --mode production`: it uploads
`.cloudflare/output` as is, so build first. Arguments after `--` go to `cf deploy`.

Secrets: `--secrets-file` takes a flat JSON map of names to values. Keep the file outside the
repository, readable only by you (`chmod 600`); never pass a secret on the command line. Every
secret is optional: list only the ones you use. open-compute refuses an empty value, so leave an
unused secret out rather than setting it to `""`; a missing secret turns its feature off.

```json
{
  "GITHUB_WEBHOOK_SECRET": "<random string, the same as on the GitHub App>"
}
```

To change secrets without a deploy: `ocd cf --system workers secrets bulk --worker factory --body
@/secure/secrets-patch.json` (`{"secrets": {"NAME": {"name": "NAME", "type": "secret_text",
"text": "<value>"}}}`; `null` deletes one) and `ocd cf --system workers secrets list --worker
factory` (names only).

## Seed a dev board

On a dev server (`DEV_LOGIN=1`, not production), a superadmin can call `dev.seed` (web only, never
MCP): it creates (or completes) their team "Factory dev" with a fake claimed installation and repo
(`seed-org/seed-repo`) and one card in each lane (two with leads). Run it as often as you like; it only adds what is missing. Its leads have keys nobody
holds, so no agent can act as them. Elsewhere it answers `not_found`.

```bash
curl -s -c /tmp/factory.jar -H 'content-type: application/json' \
  -d '{"email":"you@example.com"}' $URL/auth/dev-login          # the first account is a superadmin
curl -s -b /tmp/factory.jar -H "Origin: $URL" -H 'content-type: application/json' -d '{}' $URL/api/rpc/dev.seed
```

A write that carries the session cookie must come from Factory's own origin (a browser says so;
curl needs `-H "Origin: $URL"`), and `/api/rpc` takes `application/json` only.

## Verify

After a deploy, check each of these (`$URL` as above, `$J` a cookie jar):

1. **Health:** `curl -s $URL/healthz` answers `{"ok":true}`; `curl -s $URL/` is the web app's HTML.
2. **Dev login:** `curl -s -c $J -H 'content-type: application/json' -d '{"email":"you@example.com"}'
   $URL/auth/dev-login` answers `{"ok":true,...}` (and the sign-in page offers it in a browser).
3. **Create a team:** `POST $URL/api/rpc/teams.save` with `{"name":"Smoke"}` (cookie `-b $J`,
   `-H "Origin: $URL"`); `teams.list` shows it. Without the `Origin` header the same call answers
   403, and with `content-type: text/plain` 415.
4. **Create a card:** run `dev.seed` (above), take a repo id from `installations.list`
   `{"teamId":"<Factory dev team id>"}` (each installation lists its `repos`), then `cards.create`
   `{"teamId":…,"repoId":…,"title":"Smoke card"}`.
5. **The board shows it:** `cards.list` `{"teamId":…}` includes "Smoke card", and so does the Board
   screen in a browser signed in as the same person.
6. **MCP with a PAT:** `tokens.create` `{"name":"smoke"}` returns a token (shown once); then
   `claude mcp add --transport http factory $URL/mcp --header "Authorization: Bearer <token>"` and
   call `cards_list` with the team id.
7. **A GitHub webhook delivered twice:** sign a body with `GITHUB_WEBHOOK_SECRET` and post it twice
   with the same delivery id; the first answers 202, the second 200 `{"ok":true,"duplicate":true}`
   (open-compute reports the existing Workflow instance as "already exists"):

   ```bash
   BODY='{"zen":"smoke"}'; SIG=$(printf %s "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/.* //')
   for i in 1 2; do curl -s -w ' %{http_code}\n' -H "X-GitHub-Event: ping" -H "X-GitHub-Delivery: smoke-1" \
     -H "X-Hub-Signature-256: sha256=$SIG" -H 'content-type: application/json' -d "$BODY" $URL/hooks/github; done
   ```

8. **An unknown Workflow instance:** the webhook route treats a lookup error mentioning "not found"
   as "no such instance" (`instanceExists` in `src/github/webhook.ts`). Check open-compute's wording
   with `ocd cf --system workflows instances get no-such-delivery --workflow-name
   factory-github-event`: the error should say "not found" (any case, with or without a space).
   That is the API's wording; the binding's own (`flow.get` in the Worker) shows only in the logs
   (`ocd --system logs`) when a lookup fails. A different wording makes a redelivery whose Workflow
   was never started answer 500 instead of starting it.

9. **A fresh team object's first call** (`ctx.id.name`): right after `teams.save` creates a team, the new
   team's first op (`cards.list` `{"teamId":…}`) answers `{"ok":true,"data":[]}`. A `not_found`
   there means open-compute names the object differently from `idFromName` (`ScopedObjectBase`
   checks the ref against `ctx.id.name` when the runtime gives it).
10. **A failing op leaves nothing** (`storage.transaction` rollback on open-compute): every op's
    writes and change-log entries rely on it. No Factory op fails after a write on demand, so
    deploy a scratch Worker with a SQLite Durable Object whose `fetch` runs
    `await ctx.storage.transaction(async () => { ctx.storage.sql.exec('INSERT INTO t VALUES (1)');
    throw new Error('x'); })` (table `t` created first), catches the throw, and answers
    `SELECT count(*) FROM t`: it must be 0. Delete the scratch Worker afterwards.
11. **Missing secrets are optional:** a deploy without an optional secret (e.g. `POSTHOG_KEY`)
    starts, `/healthz` answers, and the feature reads as off (`/api/capabilities` shows
    `posthog: null`). (open-compute refuses an empty secret value.)
12. **A claim right after an unclaimed delivery** (`sendEvent` before `waitForEvent`):
    open-compute must keep an event sent before the instance waits for it, or a claim that lands
    just then wakes nothing until the hourly claim check. An instance reaches its wait about
    130 ms after the delivery, faster than any claim through GitHub, so a script makes the order
    happen (pausing the waiting instance, sending the claim's event, resuming it) and checks the
    usual order too. It needs `DEV_LOGIN=1` and the webhook secret:

    ```bash
    node workers/factory/scripts/smoke-claim-signal.mjs --url $URL   # --secrets <path>
    ```

    Both lines say PASS (exit 0) when each instance woke and ran its `apply` step.
13. **A long `inbox.wait` over ocd:** with an orchestrator key, call `inbox_wait` with
    `{"waitSec":55}` on an empty inbox; it answers `[]` after about 25 s, the server's cap
    (open-compute ends a Durable Object call after 30 s), not a 503, and a message routed to the
    agent during the wait ends it early.
14. **Duplicate deliveries and an unknown instance:** items 7 and 8 above (open-compute's "already
    exists" and "not found" wording).
15. **An MCP client signs in with OAuth:** register a client, authorize while signed in (the
    host sends the browser to `/oauth/consent`), approve through the consent API the page uses,
    exchange the code and list the MCP tools with the token. It needs `DEV_LOGIN=1`:

    ```bash
    node workers/factory/scripts/smoke-oauth.mjs --url $URL
    ```

    Seven lines say PASS (exit 0); the last checks that the tools include `cards_list` (another
    app's tool with `--expect-tool <name>`: Study's smoke check runs it that way). Then open the consent page once in a browser (connect any MCP
    client that signs in, such as a claude.ai connector) and check it shows Factory's text.

## Register a GitHub App

The quick way is the script, which uses GitHub's manifest flow with the settings below and saves
the credentials for you: the private key, client secret and webhook secret merged into the secrets
file (mode 600), the App id, slug and client id in `app.env` beside it.

```bash
npx smee-client --url https://smee.io/<channel> --target $URL/hooks/github   # in its own terminal
npm run register-app -w @nrvo/factory -- --url $URL --webhook https://smee.io/<channel>
# options: --org <login>, --name <app name>, --secrets <path> (default ~/.config/nrvo-factory/secrets.json)
```

It opens a local page that sends you to GitHub to confirm; then rebuild with `app.env` loaded and
redeploy, as it prints. By hand instead:

Register a separate App per deployment (a private one, under your user or an organization you
own): Settings, Developer settings, GitHub Apps, New GitHub App.

- **Webhook URL**: `<public>/hooks/github`, where `<public>` is `FACTORY_PUBLIC_URL`. GitHub cannot
  reach a `.localhost` origin: put a relay in front (create a channel at https://smee.io, set it as
  the Webhook URL and run `npx smee-client --url https://smee.io/<channel> --target
  $URL/hooks/github`). **Webhook secret**: any random string; the same goes in
  `GITHUB_WEBHOOK_SECRET`.
- **Setup URL** and **Callback URL**: `<public>/github/setup`. Turn on **Request user
  authorization (OAuth) during installation**: GitHub then sends the installer back (to the
  Callback URL) with a one-time code, and Factory uses it to confirm that this GitHub user can
  administer the installation. The redirect must still carry Factory's `state` parameter: the
  claim is refused without it. Only a new installation comes back from the install page: when the
  App is already installed on the account, Install opens that installation's settings on GitHub
  and Save never returns. For that case Setup has **Connect an existing installation**: GitHub
  sign-in only, back to the same Callback URL, where Factory claims an installation of the App
  that the person administers and no team has claimed.
- **Repository permissions**: Contents read and write, Pull requests read and write, Issues read
  and write, Checks read, Metadata read. **Organization permissions**: Members read (the claim
  confirms an organization admin; the event apply asks whether a private member is one).
- **Subscribe to events**: Issues, Issue comment, Pull request, Pull request review, Pull request
  review comment, Check suite, Push, Installation, Installation repositories.
- Make it private. Generate a private key; its PEM text goes in `GITHUB_APP_PRIVATE_KEY`. Copy the
  App id, slug and client id into the build's environment and a new client secret into
  `GITHUB_APP_CLIENT_SECRET`.

Check what GitHub sent under the App's Advanced tab (Recent deliveries) and redeliver from there:
a repeated `X-GitHub-Delivery` is answered 200 and applied once.

## Install the App and claim it

Protect each repository before installing the App on it: a ruleset on its default branch that
requires at least one approving review and approval of the most recent push, with the Factory App
not on its bypass list. Leads get no GitHub token for any other repository (Setup shows which are
protected). With `FACTORY_GITHUB_ACCOUNTS` set, only an installation on a listed account can be
claimed; any other is refused on the Setup screen.

1. Sign in, open Setup, pick a team, and choose Install. Factory sends you to
   `github.com/apps/<slug>/installations/new` with a one-time state.
2. Choose the account and repositories. GitHub returns you to `<public>/github/setup`.
3. That route is bound to your session: the person who started the install must be signed in on the
   same browser. It checks the code with GitHub, then attaches the installation to the team that
   started it. A different signed-in person, an expired state or a non-admin on GitHub gets a
   refusal on the Setup screen, and nothing is attached.
4. Already installed on the account (GitHub never returns from an existing installation's
   settings)? Choose **Connect an existing installation** instead. GitHub asks you to sign in (at
   once, if you did before) and returns you to the same route, which finds the App's
   installations you administer that no team has claimed: one is attached; with several, Setup
   asks which account; with none, it says so.

A delivery for an installation no team has claimed yet waits (its Workflow, up to 7 days) and is
applied once the claim comes.

## Who may do what

- Setup lists the team's members and invites. Owners and admins invite by email, change a member
  between admin and member, and remove members (only the owner changes or removes admins). An
  invite does not let in an account still waiting for a superadmin's approval.
- Owners and admins claim installations, move any card by hand
  (`cards.setLane`) and retire a card's lead. Members create cards, run an orchestrator and see the
  board.
- A message from an `OWNER`, `MEMBER` or `COLLABORATOR` goes straight to its agent, and so does one
  from a private member of the installation's organization. Anyone else's text (an issue opened or
  edited, a comment, a review) is **dropped**: no card, no message, and its stored payload is
  forgotten. What reports on a pull request (merged, closed, reopened, CI failed, a conflict)
  still reaches its lead. The trigger word is `@agent` (any case, whole word).
- **Lockdown:** `FACTORY_GITHUB_ACCOUNTS` and `FACTORY_GITHUB_USERS` are checked at the webhook,
  before anything is stored. A delivery from another installation account, or sent by anyone not on
  the users list (Factory's own App passes; a CI result passes, trimmed to what routing reads), is
  answered `202 {"ok":true,"ignored":true}` and leaves nothing behind. An installation on another
  account can't be claimed. Set both to `*` to open Factory up.
- **Leads work only on protected repos.** `github.token` refuses a repo unless a ruleset on its
  default branch requires at least one approving review and approval of the most recent push, and
  the Factory App can't bypass it (classic branch protection doesn't count). It answers `forbidden`
  with the reason; when GitHub can't be asked, it says it could not confirm. Answers are cached a
  minute (10 s when GitHub erred). Setup shows each repo as protected, unprotected or unknown.
  Protect each repo before installing the App on it.
- Undo (`changes.revert`) restores cards and messages. Lead, installation and orchestrator changes
  cannot be undone, and a change GitHub or the service made needs an owner or admin.

## Known limits

- **Card text can be an outsider's.** A member's `@agent` on an outsider's issue makes a card whose
  title and body are the outsider's words. Agents treat every card title, card body and message as
  data.
- **`@agent` in the body of a newly opened pull request is not routed.** Ask in a comment instead.
- **Other bots' comments (CI, codecov) are dropped** like any untrusted author's.
- **The orchestrator cannot reply on GitHub yet.** `github.token` is for leads (nrvo-ai/nrvo#627).

## Agents

An agent connects over MCP at `/mcp` as the person who runs it, in one of two ways:

- **OAuth**, for MCP clients that sign in (a claude.ai connector, for example): the client finds
  the host's OAuth server through `/.well-known/oauth-protected-resource/mcp`, the person signs in
  and approves it on `/oauth/consent` (the shared consent screen from `@nrvo/ui`), and the client
  gets a token. To cut a client off, remove the connection in that client (Setup lists personal
  access tokens only).
- **A personal access token** from Setup (`Authorization: Bearer <token>`).

Either way it adds a per-agent key: `orchestrator_register` and `leads_register` return one,
shown once. `FACTORY_INSTRUCTIONS` in `src/mcp.ts` is what the agent reads.
