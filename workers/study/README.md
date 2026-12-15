# Study on Workers

Study's Worker for open-compute: Study's own ops, MCP and OAuth, documents (the allowlist,
documents, snapshots, feeds; fetched by `services/fetch`), the wiki (space wikis and the team
wiki, keyword search, lint, claims, communities, gates, approvals, `wiki.move`), and the Study
web app. Recordings, search by meaning and exports are not ported yet; the web app hides
recordings and exports.

## Develop

```
npm test -w @nrvo/study-worker
npm run dev -w @nrvo/study-worker      # cf dev
npm run db:generate -w @nrvo/study-worker
```

## Settings

Text bindings, read from the build's environment: `STUDY_PUBLIC_URL` (required in production),
`DEV_LOGIN` (`1`: email-only sign-in on localhost), `STUDY_REQUIRE_APPROVAL` (`0`: open sign-up),
`SUPERADMIN_EMAILS`, `GOOGLE_CLIENT_ID`, `POSTHOG_HOST`, `STUDY_NODE_ENV`.

`FETCH_URL`: where the Worker reaches `services/fetch` (default `http://127.0.0.1:8790`).

Secrets (optional, set at deploy): `GOOGLE_CLIENT_SECRET`, `POSTHOG_KEY`, `FETCH_SECRET` (shared
with `services/fetch`; without it documents are never fetched and each fetch fails with "The
fetch service is not configured.").

Resources: the R2 bucket `study-documents` (snapshots' raw bytes; create it once with
`ocd cf --system r2 buckets create --name study-documents`) and the Workflows `study-doc-fetch`
and `study-feed-poll`. Feeds need no schedule: each space's object sets its own alarm for its
next feed due. (No cron trigger: on the local daemon a Worker with one gets a second deployment
on every deploy, and its Workflows' calls into objects then fail with `DO_VERSION_STALE`.)

## Deploy on open-compute (local daemon)

The Worker serves Study's web app (`apps/study/web`, built into its assets through `web/main.tsx`).
Build with the settings in the environment, then deploy with `ocd` (as Factory's README describes):

```
URL=http://study.<account-id>.localhost:8787
STUDY_NODE_ENV=development DEV_LOGIN=1 STUDY_REQUIRE_APPROVAL=0 STUDY_PUBLIC_URL=$URL \
  npm run build -w @nrvo/study-worker
npm run deploy -w @nrvo/study-worker -- --secrets-file ~/.config/nrvo-study/secrets.json
```

The secrets file holds `FETCH_SECRET` (and any of `GOOGLE_CLIENT_SECRET`, `POSTHOG_KEY`). Make it
once without printing it, then start `services/fetch` with the same secret
(`services/fetch/README.md`):

```
umask 077; mkdir -p ~/.config/nrvo-study
[ -f ~/.config/nrvo-study/secrets.json ] ||
  printf '{"FETCH_SECRET":"%s"}' "$(openssl rand -hex 32)" > ~/.config/nrvo-study/secrets.json
```

## Smoke checks

```
node workers/study/scripts/smoke.mjs --url $URL
```

Needs `DEV_LOGIN=1` (it signs in as `smoke-study@example.com`). It checks that the capabilities
report the ported areas, creates and renames a space (the rename reaches `spaces.list` through
the space's outbox), lists the MCP tools with a personal access token (`spaces_list`, never
`spaces_update`), and runs the OAuth flow with Factory's `smoke-oauth.mjs --expect-tool
spaces_list`. Then it puts `example.com` on the space's allowlist, proposes and approves
`https://example.com/`, waits on `jobs.list` (`waitSec`) for the fetch Workflow, reads the text
and finds it with `documents.find "example domain"` (needs `services/fetch` running with this
Worker's `FETCH_SECRET`, and the internet). Last, it writes a space page and a team page linking
each other, waits for each to list the other's backlink (the team index learns the space page
through the outbox), checks `wiki.lint` finds no unresolved link, and finds the space page with
`wiki.search`. Each run leaves one space and two wiki pages behind.

In a browser: sign in, create a space, open it (an overview with its topics and recent activity;
documents, sources, the wiki and skill approvals; no exports or recordings links), add a domain to the allowlist,
propose and approve a page, and see it fetched, and connect an agent with OAuth (the
consent page has Study's wording).

## Catalog parity

`src/catalog.test.ts` compares the ported ops with Postgres Study's. When Postgres Study's ops
change, run `node workers/study/scripts/postgres-catalog.mjs` and port the change.
