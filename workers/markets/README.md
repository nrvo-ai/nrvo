# Markets on Workers

The market Worker for open-compute: a team's desk of authored market data (exposures, labels
with their memberships, and notes, undoable), MCP and OAuth for agents, and the signed client of the analysis service
(`services/analysis`). There is no web app yet: use it through MCP, with OAuth or a personal
access token.

## Develop

```
npm test -w @nrvo/markets-worker
npm run dev -w @nrvo/markets-worker      # cf dev, http://localhost:5186
npm run db:generate -w @nrvo/markets-worker
```

## Run it locally

The analysis service in Docker, seeded with the fixture entities, and the Worker under `cf dev`,
then the end-to-end check. From the repo root:

1. Secrets, once, without printing them (`.env.market` and `.dev.vars` are git-ignored):

   ```
   umask 077
   S=$(openssl rand -hex 32)
   printf 'ANALYSIS_SECRET=%s\nANALYSIS_MASK_KEY=%s\n' "$S" "$(openssl rand -hex 32)" > .env.market
   printf 'ANALYSIS_SECRET=%s\n' "$S" > workers/markets/.dev.vars
   unset S
   ```

   Under `cf dev` the Worker reads `ANALYSIS_SECRET` from `workers/markets/.dev.vars` (it is
   declared as a secret only in dev, `cloudflare.config.ts`); it must equal the service's.

2. Seed the catalog with `services/analysis/contract-fixtures/entities.json` (ZIM, WMT, Freight
   PPI, Meta, BBBY), then start the service on `127.0.0.1:8791`. Seed while the service is
   stopped (DuckDB lets one process open the catalog), and only once per volume (the fixture ids
   are fixed). A catalog made before runs had owners (desks) is refused at start: take the volume
   down (`down -v`) and seed again:

   ```
   docker compose -f compose.market.yaml --env-file .env.market run --rm \
     -v "$PWD/services/analysis/contract-fixtures:/fixtures:ro" \
     analysis /app/.venv/bin/python -m analysis.seed /fixtures/entities.json
   docker compose -f compose.market.yaml --env-file .env.market up -d
   curl http://127.0.0.1:8791/healthz      # {"ok":true}
   ```

3. The Worker on `http://localhost:5186`, with the dev sign-in and open sign-up (text bindings,
   read from the environment):

   ```
   DEV_LOGIN=1 MARKETS_REQUIRE_APPROVAL=0 ANALYSIS_URL=http://127.0.0.1:8791 \
     npm run dev -w @nrvo/markets-worker
   ```

4. The end-to-end check (`scripts/e2e.ts`; `-- --url <worker> --analysis <service>` to point it
   elsewhere):

   ```
   npm run e2e -w @nrvo/markets-worker
   ```

   It signs in a fresh account with the dev sign-in and drives the Worker's HTTP RPC
   (`/api/rpc/<op>`): `desks.list`, two exposures and a label with two members on the fixture
   entities, `runs.start full`, `runs.get` until the service's run is `done` (60 s at most) and
   owned by the desk, `market.read run.orphans` empty and naming the run's `snapshotAt`, the label undone (its memberships, then its creation), and
   `runs.start authored`, built on that full run with a higher `snapshotSeq`. It prints one
   `ok`/`FAIL` line per check and exits 1 on any failure. Each run leaves one account and desk
   behind.

5. Tear down: stop `cf dev`, then `docker compose -f compose.market.yaml --env-file .env.market
   down -v` (the volume holds the catalog and runs).

## Settings

Text bindings, read from the build's environment: `MARKETS_PUBLIC_URL` (required in production),
`DEV_LOGIN` (`1`: email-only sign-in on localhost), `MARKETS_REQUIRE_APPROVAL` (`0`: open sign-up;
by default new accounts wait for a superadmin, and the first account is one), `SUPERADMIN_EMAILS`,
`GOOGLE_CLIENT_ID`, `MARKETS_NODE_ENV`.

`ANALYSIS_URL`: where the Worker reaches `services/analysis` (default `http://127.0.0.1:8791`, the
port `compose.market.yaml` publishes). Runs go there through each desk's outbox: while the service
is unreachable, refuses the signature (a different `ANALYSIS_SECRET`, or clocks more than 5
minutes apart) or no secret is set, a run stays `queued` and is retried until that is fixed
(runs_get says why); other refusals, such as an authored run with no full run to build on, fail it.

Secrets (optional, set at deploy): `GOOGLE_CLIENT_SECRET` (with `GOOGLE_CLIENT_ID`: Google
sign-in, as Study's) and `ANALYSIS_SECRET` (shared with the service; without it every call fails
with "The analysis service is not configured", so exposures cannot be written and runs wait,
queued, until it is set).

## Nightly runs

A cron trigger (`cloudflare.config.ts`: `30 22 * * 1-5`, 22:30 UTC on weekdays, after the US
close) starts a full analysis run on every desk that has had an op, as the system
(`system:nightly` in runs_list). A desk whose nightly run is still queued does not get another.
Each run is sent with its desk as `owner`: on the service a desk reads, builds on and keeps only
its own runs.

## Deploy on open-compute (local daemon)

Build with the settings in the environment, then deploy with `ocd` (as Study's README describes):

```
URL=http://markets.<account-id>.localhost:8787
MARKETS_NODE_ENV=development DEV_LOGIN=1 MARKETS_REQUIRE_APPROVAL=0 MARKETS_PUBLIC_URL=$URL \
  ANALYSIS_URL=http://127.0.0.1:8791 npm run build -w @nrvo/markets-worker
npm run deploy -w @nrvo/markets-worker -- --secrets-file ~/.config/nrvo-markets/secrets.json
```

The secrets file holds `ANALYSIS_SECRET` (and `GOOGLE_CLIENT_SECRET` if wanted). Make it once
without printing it, then start the service with the same secret in `.env.market`
(`services/analysis/README.md`):

```
umask 077; mkdir -p ~/.config/nrvo-markets
[ -f ~/.config/nrvo-markets/secrets.json ] ||
  printf '{"ANALYSIS_SECRET":"%s"}' "$(openssl rand -hex 32)" > ~/.config/nrvo-markets/secrets.json
docker compose -f compose.market.yaml --env-file .env.market up -d
```

Connect an agent to `$URL/mcp` with OAuth, or with a personal access token
(`Authorization: Bearer <token>`).
