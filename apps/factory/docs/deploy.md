# Deploying Factory

Factory in production is one Docker Compose stack, `apps/factory/compose.yaml`, with four services:

- `app`: the API, the MCP server and the web board on port 8791. It applies migrations when it
  starts.
- `worker`: the same image running `node src/worker.ts`. It processes GitHub deliveries and PR
  checks.
- `postgres`: Postgres 17 with pgvector, on its own volume. It publishes no port.
- `cloudflared`: a Cloudflare Tunnel that dials out and forwards your public hostname to
  `http://app:8791`. The stack opens no ports on the host, so it can run behind NAT.

The image builds for linux/amd64 and linux/arm64: every runtime dependency is plain JavaScript.
Running Factory on your own machine for development is covered in [factory.md](factory.md).

## What you need

- A host with Docker and Compose v2. Inside an LXD container, set `security.nesting=true`.
- A checkout of this repository on the host.
- A Cloudflare Tunnel with a public hostname, for example `factory.example.com`, routed to
  `http://app:8791`. Copy the tunnel's token; it goes in `CLOUDFLARE_TUNNEL_TOKEN` below.
- A Google OAuth client (web application) with the redirect URI
  `https://factory.example.com/auth/google/callback`. Production sign-in is Google; the dev login
  is off.
- A GitHub App for this Factory, set up as in [Register the GitHub App](#register-the-github-app)
  below.

If the zone uses Bot Fight Mode or WAF challenges, exempt `POST /hooks/github`: GitHub cannot
answer a challenge, and its deliveries would fail.

## Settings

Put the settings in `.env.factory` at the root of the checkout, mode 0600. Git ignores it.

| Variable                                           |                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `FACTORY_PUBLIC_URL`                               | Required. The public origin, e.g. `https://factory.example.com`.                      |
| `FACTORY_POSTGRES_PASSWORD`                        | Required. Generate one, e.g. `openssl rand -hex 24`.                                  |
| `CLOUDFLARE_TUNNEL_TOKEN`                          | Required. The tunnel's token.                                                         |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`         | The Google OAuth client.                                                              |
| `SUPERADMIN_EMAILS`                                | Comma-separated emails that approve new accounts.                                     |
| `FACTORY_REQUIRE_APPROVAL`                         | Default on: new accounts wait for a superadmin. `0` opens sign-up.                    |
| `FACTORY_GITHUB_ACCOUNTS`                          | Required. GitHub accounts Factory accepts installs from, e.g. `nrvo-ai`; `*` for any. |
| `FACTORY_GITHUB_USERS`                             | Required. GitHub logins whose activity Factory acts on; `*` for any trusted author.   |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`                 | From the App's settings page.                                                         |
| `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` | The App's OAuth credentials (install check).                                          |
| `GITHUB_WEBHOOK_SECRET`                            | The App's webhook secret.                                                             |
| `FACTORY_WORKER_CONCURRENCY`                       | Optional. Jobs the worker runs at once (default 2).                                   |

The App's private key goes in `apps/factory/secrets/github-app.pem`. Git ignores that folder too.
The containers run as uid 1000, so make the key readable by that uid and nobody else:

```bash
install -d -m 0700 -o 1000 -g 1000 apps/factory/secrets
install -m 0400 -o 1000 -g 1000 /path/to/downloaded.pem apps/factory/secrets/github-app.pem
```

Without the GitHub settings Factory still starts, and `/hooks/github` answers `503`.

## Start it

From the root of the checkout:

```bash
docker compose -f apps/factory/compose.yaml --env-file .env.factory up -d --build
docker compose -f apps/factory/compose.yaml --env-file .env.factory ps     # app (healthy), worker, postgres, cloudflared
docker compose -f apps/factory/compose.yaml --env-file .env.factory logs -f app worker
```

Then open the public URL and sign in with a `SUPERADMIN_EMAILS` address.

## Update it

Deploy a reviewed commit of `main`. Stop the worker before deploying a commit with new migrations,
so an old worker can't write rows the migration already closed (`up` starts the new one):

```bash
docker compose -f apps/factory/compose.yaml --env-file .env.factory stop worker   # new migrations only
git fetch origin && git checkout --detach <sha>
docker compose -f apps/factory/compose.yaml --env-file .env.factory up -d --build
```

Migrations run when `app` starts. The worker waits until `app` is healthy. To roll back, check out
the previous sha and run the same command. A migration is never reverted, so restore a backup if
one must be undone.

## Back it up

The database is the only state, and nothing backs it up for you. A nightly dump, for example from
a systemd timer or cron on the host:

```bash
docker compose -f apps/factory/compose.yaml --env-file .env.factory exec -T postgres \
  pg_dump -U factory -Fc factory > "backups/factory-$(date +%F).dump"
find backups -name 'factory-*.dump' -mtime +14 -delete
```

Copy the dumps off the host. To restore one, stop `app` and `worker` first:

```bash
docker compose -f apps/factory/compose.yaml --env-file .env.factory stop app worker
docker compose -f apps/factory/compose.yaml --env-file .env.factory exec -T postgres \
  pg_restore -U factory -d factory --clean --if-exists < backups/factory-<date>.dump
docker compose -f apps/factory/compose.yaml --env-file .env.factory up -d
```

## Register the GitHub App

Create the App under the organization it will serve. Use the settings in
[factory.md](factory.md#register-a-github-app-for-development), with the public URL in place of the
dev one:

- **Webhook URL:** `https://factory.example.com/hooks/github`, with a generated secret.
- **Setup URL** and **Callback URL:** `https://factory.example.com/github/setup`, with **Request
  user authorization (OAuth) during installation** turned on.
- The same repository and organization permissions and the same events.
- **Only on this account**, so only that organization can install it.
- Protect each repository before installing the App on it (a ruleset on the default branch
  requiring one approving review and approval of the most recent push, that the App can't
  bypass). Factory refuses tokens for repositories
  that are not protected.
- Set `FACTORY_GITHUB_ACCOUNTS` and `FACTORY_GITHUB_USERS` to the accounts and people allowed in
  (Factory won't start without them in production). `*` opens either list to anyone the trust
  rules in [factory.md](factory.md#who-may-do-what) accept.

The agent-factory plugin's `create-github-app` tool does this through GitHub's manifest flow. The
private key, client secret and webhook secret go into the settings above. Then install the App from
Factory's Setup page, which ties the installation to your team.
