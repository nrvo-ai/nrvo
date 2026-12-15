# Study on Workers

Study's Worker for open-compute: Study's own ops, MCP and OAuth, and the Study web app. The
documents, wiki and recordings areas are not ported yet and stay hidden.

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

Secrets (optional, set at deploy): `GOOGLE_CLIENT_SECRET`, `POSTHOG_KEY`.

## Deploy on open-compute (local daemon)

The Worker serves Study's web app (`apps/study/web`, built into its assets through `web/main.tsx`).
Build with the settings in the environment, then deploy with `ocd` (as Factory's README describes):

```
URL=http://study.<account-id>.localhost:8787
STUDY_NODE_ENV=development DEV_LOGIN=1 STUDY_REQUIRE_APPROVAL=0 STUDY_PUBLIC_URL=$URL \
  npm run build -w @nrvo/study-worker
npm run deploy -w @nrvo/study-worker    # add -- --secrets-file <file> for GOOGLE_CLIENT_SECRET, POSTHOG_KEY
```

## Smoke checks

```
node workers/study/scripts/smoke.mjs --url $URL
```

Needs `DEV_LOGIN=1` (it signs in as `smoke-study@example.com`). It checks that the capabilities
report the unported areas, creates and renames a space (the rename reaches `spaces.list` through
the space's outbox), lists the MCP tools with a personal access token (`spaces_list`, never
`spaces_update`), and runs the OAuth flow with Factory's `smoke-oauth.mjs --expect-tool
spaces_list`. Each run leaves one space behind.

In a browser: sign in, create a space, open it (an overview with its topics and recent activity;
no wiki, documents, sources, exports or recordings links), and connect an agent with OAuth (the
consent page has Study's wording).

## Catalog parity

`src/catalog.test.ts` compares the ported ops with Postgres Study's. When Postgres Study's ops
change, run `node workers/study/scripts/postgres-catalog.mjs` and port the change.
