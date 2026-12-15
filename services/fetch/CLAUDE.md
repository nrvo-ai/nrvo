# @nrvo/fetch-service — working notes for agents

What a Worker cannot do safely for Study's documents: DNS-checked fetching with the space's
allowlist and robots.txt on every hop, extraction of hostile bytes in a worker thread, and feed
parsing. Study's Workflows (`workers/study/src/flows/`) call it over HMAC-signed HTTP; the wire
contract and the signing are `packages/documents/src/service/` (shared by both sides).

```
src/server.ts   createFetchServer: /fetch, /extract, /feed (signed), /healthz
src/spacing.ts  waitSlot: per-host spacing in this process (the arXiv API, ≥ 3 s apart)
src/main.ts     FETCH_SECRET (required), PORT (8790), HOST (0.0.0.0)
Dockerfile      node:24-slim, built from the repository root
```

## Rules

- **It reuses the documents module's own guarded code**: `guardedFetch` (`net.ts`),
  `robotsAllows`, `extractIsolated`, `parseFeed`. Never `fetch()` or `http.request` directly,
  never relax `isPublicAddress` outside tests, never call a parser on fetched bytes in this
  process's own thread (feeds are the module's one exception, as on Postgres).
- **The caller decides what is allowed** (`allowHosts`, `robotsExemptHosts`); the service
  enforces it on every hop. It keeps no state but the robots.txt cache and the arXiv spacing:
  run ONE instance, or the arXiv spacing no longer holds.
- **Every route but `/healthz` checks the signature** (401 otherwise; 5-minute window). Never log
  request bodies, fetched bytes or the secret.
- A refusal is 422 with a `ServiceError` (`permanent` for codes a retry cannot fix); 502 is a
  transient failure the caller retries.
- A contract change (`packages/documents/src/service/contract.ts`) updates the service and
  `workers/study/src/fetchService.ts` in one commit.
- Imports: `@nrvo/documents` subpaths (`/net`, `/robots`, `/extract`, `/extractRun`, `/feeds`,
  `/service`, `/workers/urls`) and Node built-ins. Never the Postgres platform, an app or a
  Worker (lint enforces it). Erasable TypeScript only; relative imports end in `.ts`.

## Testing

`npm test -w @nrvo/fetch-service`: no internet; the documents module's fixture server
(`@nrvo/documents/testing/server`) with a fake resolver.
