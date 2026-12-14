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
