# @nrvo/media — working notes for agents

The media module: **recordings** (audio and video files placed on a source's timeline, with
their waveform peaks), YouTube download and the team's YouTube sign-in (yt-dlp), YouTube
**comments** (parsing, anchors, hotspots), and video **compilations** (the ffmpeg builder). The
design is `docs/developers/platform-modules.md` (step 4 and "Step 4 as built"); same shape as
`packages/transcripts` and `packages/knowledge`.

## Recipes

- Read [recipes/add-import-path.md](recipes/add-import-path.md) when recordings should arrive a new
  way (a podcast feed, a Zoom or Drive link, a new local-helper flow), or when media's host
  functions or key layout change.
- A table change on its own: `docs/developers/recipes/schema-change.md`; transcription: `packages/transcripts`.

## Vocabulary

- **Recording** is media's own concept (table `audio_segments`, ids `aud_…`). Do not call it a
  "source": a **source** is what a variant places recordings on and what citations point at
  (AutoLogger: a session), and the documents module (`packages/documents`: papers, posts) sits
  beside media. **Space**: where a source lives (a show).
- Columns and wire fields keep AutoLogger's names (`sessionId`, `showId`, `audio_segment`):
  renaming needs a data migration and would break MCP clients. Write new code in recording /
  source / space terms.

## Layout

```
src/contract/      web-safe types (CompilationStatus); @autologger/contract re-exports them
src/schema.ts      the seven tables, pgSchema('media'); FKs point down (kernel) or within
src/host.ts        MediaHost: spaceTeam, sourceVideos, recordingsDeleted
src/config.ts      configureMedia(host, settings) — yt-dlp/ffmpeg settings, read on each use
src/keys.ts        object key layout (recordings, peaks, compilations) — never change a key shape
src/recordings.ts  slots, stored states, a recording's active job
src/cleanup.ts     deleteRecordings (→ host.recordingsDeleted), deleteSourceMedia,
                   deleteSpaceMedia, recordingStarts
src/youtube.ts     yt-dlp runs;  src/youtubeCookies.ts  the team sign-in, rotation
src/waveform.ts    ffmpeg peaks;  src/comments.ts  comment parsing and hotspots
src/compilations.ts  clip resolution (via host.sourceVideos) and the ffmpeg builder
```

Storage itself is kernel infrastructure (`@nrvo/kernel-pg/storage`, configured by the
variant): media decides only where its objects go (`keys.ts`). The package registers no ops: the
media, comments and compilations ops and the worker jobs live in AutoLogger
(`apps/autologger/server/src/ops/{media,comments,compilations}.ts`, `worker/handlers.ts`) because each one
also creates sessions, events or jobs, or ranks across sessions and shows. See "Step 4 as built".

## Rules

- **Import only `@nrvo/kernel-pg` (and `/storage`), your own files and libraries.** Never
  `apps/*`, `@autologger/contract`, `@nrvo/transcripts` or `@nrvo/knowledge` (Biome
  enforces it). Other modules hear about media through the variant (`recordingsDeleted`).
- **Delete recordings with `deleteRecordings`** so the variant can clean up what other modules
  keep of them. Never delete `audio_segments` rows directly.
- **Anything outside the seven tables goes through `mediaHost()`.** Need more? Add a host
  function, implement it in `apps/autologger/server/src/media.ts`, add it to the fake host
  (`src/media.test.ts`).
- **Keys are forever**: objects already stored under `keys.ts` shapes; the variant deletes whole
  prefixes (`apps/autologger/server/src/storageKeys.ts`) — keep the two in step.
- Erasable TypeScript only; relative imports end in `.ts`. Raw SQL names tables unqualified
  (the variant's search_path includes `media`) or schema-qualified.
- Schema changes: edit `src/schema.ts`, then `npx drizzle-kit generate` in `apps/autologger/server` and `apps/study/server`;
  never edit generated migrations. Moving tables between schemas prompts interactively ("rename").

## Testing

- `npm test -w @nrvo/media`: key layout, comment parsing, configuration with a fake host.
  No database, no yt-dlp, no ffmpeg.
- Against real Postgres: `apps/autologger/server/src/test` (mediaCleanup, mediaSweep, sessionMedia,
  completeUpload, importFiles, playlist, compilations, waveform, youtubeAccess) with your own
  `TEST_DATABASE_URL` (a feature lead's stack provides `test_database_url`):
  `npm test -w @autologger/server`. Study mounts the module too (`recordings.test.ts`):
  `npm test -w @nrvo/study-server`; both web apps import its contract types
  (`npm test -w @autologger/web`, `npm test -w @nrvo/study-web`). Tests mock storage with `vi.mock('@nrvo/kernel-pg/storage')` and yt-dlp
  with `vi.mock('../../../../../packages/media/src/youtube.ts')` (from
  `apps/autologger/server/src/test`). Never download from YouTube in
  tests.
