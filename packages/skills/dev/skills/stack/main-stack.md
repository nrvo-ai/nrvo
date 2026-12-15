# Main stack (the user's own AutoLogger and Study)

Never stop or restart servers you did not start in this session unless the user asks. `.env` is the user's: never edit it.

## AutoLogger

| Piece                  | Where                                                                                                               | Started by                                                                                                                                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Postgres 17 + pgvector | `localhost:54329` (db `autologger`; tests use `autologger_test`)                                                    | `docker compose -f compose.dev.yaml up -d`                                                                                                                                                                                                                                 |
| S3 (SeaweedFS)         | `localhost:9000`, key `autologger` / `autologger-secret`                                                            | same                                                                                                                                                                                                                                                                       |
| API + WS + MCP         | `localhost:${PORT}` from `.env` (18081 in `.env.example`, which Vite proxies to; the server's own fallback is 8080) | `npm run dev:server`                                                                                                                                                                                                                                                       |
| Worker                 | —                                                                                                                   | `npm run dev:worker -w @autologger/server` (needs `yt-dlp` and `ffmpeg` on PATH), **or** in Docker with both included: `docker compose -f compose.dev.yaml --profile worker up -d --build` (one or the other)                                                              |
| Web (Vite)             | `localhost:5173`, proxies `/api`, `/auth`, `/oauth/*`, `/mcp`, `/ws`                                                | `npm run dev:web`                                                                                                                                                                                                                                                          |
| stt (optional, GPU)    | `localhost:8090`                                                                                                    | `docker compose -f compose.dev.yaml --profile stt up -d --build`, or from its venv: `cd apps/stt && python3 -m venv .tools && .tools/bin/pip install uv && .tools/bin/uv sync && STT_TOKEN=change-me .venv/bin/python -m stt` (the venv and `uv` bootstrap is needed once) |

`.env` at the repo root (copy `.env.example`; agents never edit it — tell the user which variable
to set). `PUBLIC_URL` is the Vite origin in dev (`http://localhost:5173`) so OAuth redirects and
MCP discovery go through the proxy. Transcription needs `DEEPGRAM_API_KEY`, or `STT_URL` (+
`STT_TOKEN`) for shows whose transcriber is `stt`. Waveforms and compilations need `ffmpeg`
(`FFMPEG_PATH` if it isn't on PATH). Search by meaning needs `EMBED_URL` (optional).

### start

1. `docker compose -f compose.dev.yaml up -d`; wait until
   `docker compose -f compose.dev.yaml exec postgres pg_isready -U autologger` succeeds.
   Once per volume, create the test database:
   `docker compose -f compose.dev.yaml exec postgres createdb -U autologger autologger_test`
   (ignore "already exists").
2. `npm install` if `node_modules` is missing.
3. Start API, worker and Vite as separate background processes. The API applies migrations on
   boot. For Vite flags (another port, `--host`) run `npx vite …` in `apps/autologger/web`.
4. Check: `curl -s localhost:5173/api/capabilities` returns `{"ok":true,…}`.

### status

Check ports 54329, 9000, `${PORT}` and 5173; `curl -s localhost:${PORT}/healthz`; and
`/api/capabilities`, which shows what is on: `storage`, `transcription` (Deepgram), `stt`,
`youtube` (YOUTUBE_IMPORT on and storage configured; it doesn't check that yt-dlp is on PATH), `googleAuth`, `devLogin`. Report each as up or down with the
error.

### seed

AutoLogger has no seed script for the main stack: sign in with the dev login and create a team in the web app. Study: see its start step 3.

### Sign in

`DEV_LOGIN=1` enables the email form on the login page and `POST /auth/dev-login {"email"}`. The
**first account ever** becomes the instance admin; later accounts are `pending` until approved in
Settings → Admin, invited to a team, or listed in `SUPERADMIN_EMAILS`.

### Local import helper

`apps/autologger/importer` (served by the API at `/api/importer/autologger-import.mjs`) uploads YouTube or
local media from the user's machine when the server can't download:
`AUTOLOGGER_URL=… AUTOLOGGER_TOKEN=… node autologger-import.mjs …`.

### stop / reset

Stop the background processes you started. `docker compose -f compose.dev.yaml down` keeps the
data; add `-v` only when the user explicitly wants to wipe the dev database and media.

## Study

Study (`apps/study`) is its own deployment: own Postgres, S3, users and migrations. It shares the
AutoLogger dev stack's stt service and embedding endpoint by URL only. Never point Study at
AutoLogger's `autologger` database: the migration sets differ. Full guide:
`apps/study/docs/study.md`.

### Pieces

| Piece                                        | Where                                                      | Started by                                                                                  |
| -------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Postgres (pgvector)                          | `localhost:54339`, db/user/password `study`                | `docker compose -f compose.study.yaml up -d`                                                |
| S3 (SeaweedFS)                               | `localhost:9010`, key `study` / `study-secret`             | same                                                                                        |
| API + MCP                                    | `localhost:8790`                                           | `npm run dev -w @nrvo/study-server` (applies Study's and the documents module's migrations) |
| Worker (fetches, feeds, exports, recordings) | —                                                          | `npm run dev:worker -w @nrvo/study-server`                                                  |
| Web (Vite)                                   | `localhost:5183`, proxies `/api`, `/auth`, `/mcp` to :8790 | `npm run dev -w @nrvo/study-web`                                                            |

The `dev` scripts read `.env.study` at the repo root (never committed, never edited by agents; if
it is missing, show the user the block in `apps/study/docs/study.md` → "Locally"). The required
values: `STUDY_DATABASE_URL=postgres://study:study@localhost:54339/study`,
`STUDY_PUBLIC_URL=http://localhost:5183`, `DEV_LOGIN=1`. `DATABASE_URL` is never read.

### start

1. `docker compose -f compose.study.yaml up -d`.
2. Start the API, worker and web app as separate background processes.
3. Seed once per database: `npm run seed -w @nrvo/study-server -- --email dev@example.com`
   (creates the first space with its topic map, hub page and seed sources).
4. Check: `curl -s localhost:5183/api/capabilities` answers `{"ok":true,…}`; open
   http://localhost:5183 and sign in with the seeded email (dev login form, or
   `POST /auth/dev-login {"email"}`).

### Optional pieces

- **Recordings** need S3 (`S3_ENDPOINT=http://localhost:9010` and the `study` keys) and `STT_URL`
  (+ `STT_TOKEN`) pointing at `apps/stt` (see the AutoLogger table above), plus `yt-dlp`.
- **Exports** go to a local bare repo `STUDY_EXPORT_DIR/<spaceId>.git` unless the space's
  Exports → Export target names a GitHub repository; that needs the GitHub App env
  (`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_PATH`, `STUDY_EXPORT_OWNERS`). Without them saving a
  GitHub target is refused.
- **Live fetches** reach only allowlisted domains. Keep live requests to a handful; the arXiv API
  is limited to one request per 3 s by the documents module.
- **An agent**: create a token under Connect an agent, then
  `claude mcp add --transport http study http://localhost:5183/mcp --header "Authorization: Bearer <token>"`
  (name it `study`: the `study` plugin's agents name its tools by op, e.g. `wiki_search`).

### Migrations

After changing a kernel, knowledge, media, transcripts or Study table definition:
`npm run db:generate -w @nrvo/study-server`. The documents module has its own set
(`packages/documents`, `npx drizzle-kit generate`). Never edit generated migrations.

### stop / reset

Stop the processes you started. `docker compose -f compose.study.yaml down` keeps data; add `-v`
only when the user explicitly wants Study's database and bucket wiped.
