# AutoLogger — Architecture

AutoLogger 3: a clean rebuild of AutoLogger, agent-native from the start, and the main app on
Nrvo. This file covers AutoLogger; the platform under it (the ops registry, authorization, change
log, realtime, jobs, migrations, modules and hosts) is in the root
[ARCHITECTURE.md](../../ARCHITECTURE.md).

## Product in one paragraph

Operators log events against running timecode during a live session (hotkeys 1–9, transport,
Bitfocus Companion hardware). Audio is recorded or imported (local file, YouTube) and transcribed
by Deepgram or the self-hosted `apps/stt` service. **The app itself never calls an LLM.** (It may call an embedding model, which only
turns text into vectors for search by meaning: see the table and _Search by meaning_ below.) External agents (Claude Code, claude.ai,
Claude Desktop, any MCP client) connect over MCP and create topics, events, dashboards and wiki
pages, acting as the user who authorised them. Every agent write applies immediately, is recorded
in the change log, and can be undone from the session's **Agents** tab.

## Decisions (fixed)

| Area               | Decision                                                                                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Language / runtime | TypeScript, Node ≥ 22, npm workspaces                                                                                                                |
| Server             | Hono on `@hono/node-server`, WebSockets via `ws`                                                                                                     |
| Web                | Vite + React 19 SPA, Tailwind v4, shadcn-style primitives on `@base-ui/react`, TanStack Query, wouter                                                |
| DB                 | Plain Postgres 17+, Drizzle ORM + drizzle-kit migrations. Authorization lives in the ops layer (no RLS)                                              |
| Auth (humans)      | Google OAuth (arctic), DB-backed session cookie. Instance superadmin approves new sign-ups. `DEV_LOGIN=1` enables a dev-only email login             |
| Auth (agents)      | OAuth 2.1 authorization server (DCR + PKCE + refresh) **and** personal access tokens. Both act as the user                                           |
| Auth (Companion)   | Device tokens created in Settings, bound to a user + show                                                                                            |
| Tenancy            | Teams → Shows → Sessions. Team roles `owner` / `admin` / `member`; members reach shows only via grants; owner/admin see all team shows               |
| Media              | S3-compatible object storage (SeaweedFS in compose) via presigned URLs                                                                               |
| Transcription      | Deepgram pre-recorded (default) or the self-hosted apps/stt service (`transcriptionEngine: 'stt'` per show or session, `STT_URL`), run by the worker |
| Search by meaning  | Optional: an OpenAI-compatible embeddings endpoint (`EMBED_URL`, Ollama with Qwen3-Embedding-4B locally); vectors in pgvector                        |
| Jobs               | Postgres `jobs` table, `FOR UPDATE SKIP LOCKED`                                                                                                      |
| Realtime           | In-process bus + Postgres `LISTEN/NOTIFY` so worker writes reach WebSocket clients                                                                   |
| Dashboards         | Declarative JSON spec (validated by Zod). No agent code ever runs; markdown rendered without HTML                                                    |
| Deploy             | Docker Compose on one host: `app`, `worker`, `postgres`, `s3` (SeaweedFS), `caddy`                                                                   |
| Tests              | Lean: ops-layer tests against real Postgres + a few E2E smoke tests                                                                                  |

## Layout

Shared packages (`@nrvo/kernel-pg`, `@nrvo/host-node`, `@nrvo/ui` and the modules) are described in the
root ARCHITECTURE.md. AutoLogger's folder:

```
apps/autologger/    the AutoLogger app, one folder (apps/autologger/CLAUDE.md):
  contract          Zod schemas + types shared by server, web and companion:
                    entities, op inputs, dashboard spec, WS messages, timecode math
  server            HTTP/WS/MCP server and the worker (same codebase, two entrypoints).
                    src/kernel.ts tells the kernel about it (types + hooks)
    src/db            Drizzle schema (AutoLogger tables; re-exports the kernel's and the
                      modules'), client, migrations
    src/knowledge.ts  AutoLogger as the knowledge module's host (shows = spaces, sessions =
                      sources, topics/events = tagged moments, S3 = wiki uploads)
    src/transcripts.ts AutoLogger as the transcripts module's host (sessions = sources, shows =
                      spaces, audio segments = recordings, show key terms/rules = settings)
    src/media.ts      AutoLogger as the media module's host (a show's team, a session's video,
                      recordings deleted → transcripts) and its yt-dlp/ffmpeg settings
    src/storageKeys.ts the bucket layout above the modules (session/show prefixes, wiki uploads)
    src/core          AutoLogger authz (team/show/session scope kinds) and realtime messages
    src/ops           one file per domain: teams, shows, sessions (incl. transport), events,
                      topics, dashboards, moments, media, comments, compilations, companion,
                      search, changes, admin, tokens; index.ts fixes the order
                      (wiki and graph ops come from @nrvo/knowledge, transcript ops from
                      @nrvo/transcripts)
    src/http          Hono app: auth routes, exports, uploads; mounts the host's RPC route
                      and static web serving
    src/ws            session, show and companion WebSockets
    src/mcp           AutoLogger's MCP configuration (instructions, prompts); the MCP
                      endpoint and OAuth server are @nrvo/host-node's
    src/worker        job runner: transcribe, youtube_import, waveform, compile,
                      youtube_comments, embed; media sweep, orphan cleanup, nightly stt re-runs
  web               the SPA: AutoLogger's routes, data hooks and screens, built on @nrvo/ui
                    (src/styles.css imports the shared theme; src/app/uiAdapter.ts is its
                    UiProvider adapter)
  companion         Bitfocus Companion module (WebSocket client)
  importer          the local import helper (autologger-import.mjs)
  docs              the docs site at /docs (with the repository's docs/developers pages)
  compose.yaml, Dockerfile, deploy/   production deploy on one host
```

## Ops

The ops registry is the platform's (root ARCHITECTURE.md). In AutoLogger every capability is one **op**: a name, a description written for both humans and agents, a Zod
input schema, a kind (`read` / `write`), the surfaces it is exposed on, and a `run(ctx, input)`.

```ts
export const createEvent = defineOp({
  name: 'events.create',
  description: 'Log an event in a session …',
  kind: 'write',
  surfaces: ['web', 'mcp', 'companion'],
  input: CreateEventInput,
  async run(ctx, input) { … },
});
```

- **HTTP**: `POST /api/rpc/:name` with JSON input → `{ ok: true, data }` or
  `{ ok: false, error: { code, message } }`. The web client is a typed wrapper (`rpc('events.create', input)`).
- **MCP**: every op with `'mcp'` in `surfaces` becomes a tool (`events.create` → `events_create`),
  description and JSON Schema straight from the op.
- **Companion WS**: ops with `'companion'` in `surfaces`.
- `ctx` carries `actor` (`{ user, via: 'web'|'mcp'|'companion'|'worker'|'system', clientName, tokenId, device }`),
  `db` (the transaction), `record()` (change-log writer), `publish()` (realtime, flushed after commit)
  and `afterCommit()` (best-effort slow cleanup such as S3 deletes, run after commit, skipped on failure).
- Long-poll ops (`jobs.list` with `waitSec`) define `watch`: it starts listening on the realtime bus
  before the transaction, waits after commit (no DB connection held; ends early on client
  disconnect via the request's AbortSignal), then the op runs again in a new transaction.
- Authorization is explicit inside `run`. The kernel's `requireScope(ctx, { kind, id }, level)`
  dispatches to scope kinds the variant registers; AutoLogger registers `team`, `show` and
  `session` in `core/authz.ts`, whose `requireTeamRole`, `requireShow(ctx, showId, level)` and
  `requireSession(ctx, sessionId, level)` wrap it.
- Errors: `AppError(code, message)`; codes `bad_request`, `unauthenticated`, `forbidden`,
  `not_found`, `conflict`, `unavailable`, `internal`. HTTP maps to 400/401/403/404/409/503/500.

## Change log, attribution and undo

Writes to session/show content (`events`, `topics`, `transcript_edits`, `session_speakers`,
the active STT run, `dashboards`, `wiki_pages`, `categories`) call `ctx.record({ entity, id, before, after, sessionId?, showId })`
in the same transaction. Each change row stores actor, surface (`via`), MCP client name, op name,
before/after JSON. `changes.revert` restores `before` (or deletes when `before` is null) and is
itself recorded. The restore is the kernel's (`revertChange`): each entity is registered with
`registerChangeEntity` (its table, plus hooks for special cases such as clock changes), and the
`changes.*` ops in `apps/autologger/server/src/ops/changes.ts` dispatch to it. The Agents tab lists the session's changes and offers undo; `/changes` lists the
whole show's, including show-level ones (wiki pages, event buttons: `sessionId` null).

## Realtime

Internally the bus has topics `scope:<kind>:<id>` (e.g. `scope:session:<id>`) and `user:<id>`;
the sockets subscribe to their scope's topic and forward messages unchanged.

Clients open `/ws/session/:id`. After authz the server sends `hello` and then pushes
`{ type: 'change', entity, op: 'upsert'|'delete', id, data? }` and `{ type: 'transport', state }`.
The web app applies them to the TanStack Query cache. The bus publishes in-process and via
`NOTIFY autologger`, so writes from the worker arrive too.

The rail opens `/ws/show/:id` for the active show (show read access): job changes and
session-list invalidations for every session of the show (`ShowServerMessage`). It relays the
`session:<id>` messages of the show's sessions plus `show_changed` on `show:<id>`, so publishers
keep publishing per session. While it is open the jobs indicator doesn't poll. Recorded changes
also become a throttled `invalidate change` hint (show-level ones are published on `show:<id>`),
which keeps `/changes` current.

## Timecode

`sessions` holds the transport: `is_rolling`, `roll_started_at`, `elapsed_frames` (accumulated
while stopped), `take`, `frame_rate`, `start_offset_frames`. Current timecode =
`start_offset + elapsed + (now − roll_started_at)·fps` while rolling. Events store
`timecode_frames` and `wall_time`. All math lives in `apps/autologger/contract/src/timecode.ts`.

## Media

1. Browser records with MediaRecorder; each segment: `media.createUpload` → presigned PUT →
   `media.completeUpload` (creates `audio_segments` row, enqueues `transcribe`).
2. Local file import: same flow with one segment.
3. YouTube import: `media.importYoutube` enqueues a job; worker runs `yt-dlp`, uploads to S3,
   then transcribes.
4. Worker `transcribe`: streams the object from S3 to Deepgram (`nova-3`, diarize, utterances), or
   with the `stt` engine submits a presigned URL to apps/stt and polls,
   stores the result as an immutable STT run (`stt_runs`, full TranscriptRun JSON in S3) and
   makes it the recording's active run; edits are re-anchored onto it and the read model is
   rebuilt (see _Transcripts_ below).
5. Playback: `media.playbackUrl` returns a presigned GET.
6. Video compilations (`compilations.*`): ranges of YouTube-imported sessions; the worker's
   `compile` job downloads just those sections with yt-dlp, re-encodes and joins them with ffmpeg
   into one MP4 under `shows/<showId>/compilations/` (see apps/autologger/docs/developers/self-hosting.md).
7. Queue order (AutoLogger's `useClaimPolicy` over `claimJob`): waveform jobs last, nightly stt
   re-runs just before them, sweep re-embeds (the worker's re-index of sessions whose transcript,
   chapters or other window context changed) before those, then `run_after`, transcriptions first, `created_at`, `id`. An import's
   transcription gets `run_after` = the import's `created_at`, so it runs before later imports.

Without a transcription engine (`DEEPGRAM_API_KEY` or `STT_URL`) and S3 config the ops return
`unavailable` and the UI says so.

## Transcripts

Transcripts v2 (docs/developers/transcripts-v2.md). Each transcription of a recording is an
immutable **run** (`stt_runs`: the words, confidence, speaker clusters and spans; one active per
recording, plus session-level imports). Corrections are **edits** (`transcript_edits`): text or
speaker changes anchored to session time and to the words they replaced, applied in order. The
**read model** `transcript_turns` (speaker turns with word timings, full-text index) and
`transcript_spans` are rebuilt from active runs + edits + speaker names (`session_speakers`,
team `speakers`) by `resolveTranscript` (packages/transcripts); every reader uses it. When a new run becomes active,
edits are re-anchored (re-applied, `satisfied` or `conflict`). Writers take the session's
transcript lock (`lockTranscript`). Agents address transcript text by time
(`transcript.edit`), never by turn id. Pre-v2 `transcript_segments` are moved once per session
(`migrateV2.ts` in the module: in the worker's background pass, or on the session's first read).

## Search by meaning

Optional (`EMBED_URL`). The worker's `embed` job cuts each transcript into ~90 s windows every
30 s and embeds them, embeds the YouTube comments, and places comments that wrote no timestamp on
the window they describe (`youtube_comment_anchors.source = 'meaning'`, only when the match is
clearly better than anywhere else in the episode). It also classifies each comment's reaction
(enjoyed, complaint, other) against example comments, so `moments.highlights` leaves complaints
out. `moments.search` scores every moment by the best window holding it, moved halfway towards
its own text's score (cached in `text_vectors`), plus a bonus for the query's words, so
paraphrases and vague descriptions find moments full-text search misses; quoted phrases stay
literal. A session is
indexed by `media.embed` or after transcription, and re-indexed by itself after edits. The model
runs outside the app (Ollama on a GPU locally); it only produces vectors, never text.

## MCP

`POST /mcp` (streamable HTTP, stateless). Bearer token = OAuth access token or PAT (`alp_…`).
Discovery: `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`,
`/oauth/register`, `/oauth/authorize` (consent page in the SPA at `/oauth/consent`),
`/oauth/token`. Tokens are random, stored as SHA-256 hashes.

## Dashboards

A dashboard is `{ version: 1, title, widgets: Widget[] }`. Widget types: `stat`, `bar`, `line`,
`pie`, `table`, `timeline`, `markdown`. Each data widget takes either static `data` rows supplied
by the agent or a named `query` over session data. The web renders specs with its own
components; nothing the agent writes is executed or rendered as HTML.

## Deliberately removed

In-app LLM calls, AI SDK / Agent SDK, per-user provider keys, autogenerate worker, AI chat,
OpenBao, multi-slot dev environments, RLS policies, the legacy "studio" model, sandboxed
dashboard code, data migration from autologger-2.
