# @nrvo/transcripts — working notes for agents

The transcripts module (transcripts v2): immutable STT **runs**, a time-anchored **edit layer**,
the derived **read model** (turns, spans), team **speakers**, the one-time legacy migration,
transcript rules and imports, and the `transcript.*` ops. Designs:
`docs/developers/transcripts-v2.md` (the model) and `docs/developers/platform-modules.md` (step 3,
the module boundary). Same shape as `packages/knowledge`.

## Recipes

- Read [recipes/review-kind.md](recipes/review-kind.md) when `transcript.edit` needs a new kind of
  correction or `transcript.review` a new worklist.
- Read [recipes/run-contract.md](recipes/run-contract.md) when a field of the TranscriptRun format
  or the stt API (profiles, jobs, error codes, statuses) changes. Its other half is
  `apps/stt/recipes/contract-change.md`; one PR.
- A new table or column: `docs/developers/recipes/schema-change.md`; an ordinary op: `docs/developers/recipes/add-op.md`; fixing one
  transcript through MCP: `autologger:transcript-cleanup`.

Anything else in the module:

1. **An op**: `transcript.*` definitions live in `src/transcriptOps.ts` (unregistered, so a
   variant can wrap them: Study's `recordings.*`), registered under their own names by
   `src/ops/transcript.ts`. Follow `docs/developers/recipes/add-op.md`; MCP tool names are public, never rename one.
2. **Data outside the nine tables**: add a host function to `src/host.ts`, implement it in
   `apps/autologger/server/src/transcripts.ts` and Study's `studyTranscriptsHost`
   (`apps/study/server/src/recordings.ts`), and add it to the fake host in `src/host.test.ts`.
3. **Pure word logic** (`src/core.ts`: apply, re-anchor, diffs, turns): unit-test in
   `src/core.test.ts`, including repeated phrases and timing drift.
4. If an op's description changed, read it as an agent will (`nrvo-dev:architecture-reviewer` diffs
   the tool list) and update the `plugins/autologger` skills that rely on it (`transcript-cleanup`).

## Vocabulary

- **Source**: what a transcript belongs to and is timed against (AutoLogger: a session).
  **Space**: where a source lives (a show). **Recording**: one piece of a source's audio, placed
  on its clock (an audio segment). Times are seconds on the source clock.
- Columns and wire fields keep AutoLogger's names (`sessionId`, `showId`, `audioSegmentId`):
  renaming needs a data migration and would break MCP clients. Write new code in source terms.

## Layout

```
src/contract/   wire types, op schemas (transcriptOpInputs), TranscriptRun v1, rules, key-term
                limits — zod only, web-safe; @autologger/contract re-exports it
schema/         transcript-run.v1.json (npm run schema; apps/stt validates against it)
src/schema.ts   the nine tables, pgSchema('transcripts'); FKs point down (kernel) or within
src/host.ts     TranscriptsHost: everything the module needs from its variant
src/config.ts   configureTranscripts(host)
src/core.ts     pure: words, re-anchoring, diffs, turns (unit-tested, no db)
src/resolve.ts  resolveTranscript: active runs + edits + speaker map → turns/spans
src/runs.ts     building, storing and activating runs (transcriber-specific mapping stays in
                the variant, e.g. deepgramToRun in apps/autologger/server/src/media/deepgram.ts)
src/edits.ts    EditWriter, speaker targets, worker edits' change records
src/changes.ts  undo of transcript entities (the variant registers transcriptChangeEntities)
src/migrateV2.ts  ensureMigrated / migrateAll: legacy transcript_segments → runs + edits
src/since.ts    transcriptChangesSince: edits and run switches after a time (the knowledge host's
                sourceChanges); flip stt_runs.active only through activateRun / deactivateRun,
                which set switched_at
src/read.ts     reads for the variant's features (dashboards, embed job, knowledge host, sweep)
src/cleanup.ts  deleteSourceTranscripts / deleteRecordingTranscripts (the variant calls them)
src/find.ts     show/team-wide find helpers
src/transcriptOps.ts  the transcript.* op definitions (not registered; `./ops/definitions`), so a
                variant can wrap them in ops of its own vocabulary (Study's recordings.*)
src/ops/transcript.ts  registers them under their transcript.* names (AutoLogger)
src/stt.ts      apps/stt HTTP client (createSttClient), errors, retry rules, poll backoff
src/sttCallback.ts  the service's signed callbacks: verify, handleSttCallback (the variants'
                /hooks/stt/:jobId route), NOTIFY, and the worker's early wake-ups of a poll
src/sttJob.ts   the transcribe pipeline: runSttJob (submit/resume/poll/validate) and
                storeTranscribedRun (insert, activate, re-anchor, rules as edits)
src/sttProfile.ts  mergeTerms, profileHash (the variant builds the profile's content)
src/voiceprints.ts  enrolled voices: enrollVoices, profileSpeakers (the profile's `speakers`),
                applyVoiceMatches (auto / suggested names when a run becomes active)
```

The package root registers nothing on import; the ops register when the variant imports
`@nrvo/transcripts/ops/transcript` (apps/autologger/server registers them last, keeping the MCP tool
order).

## Rules

- **Import only `@nrvo/kernel-pg`, your own files and libraries.** Never `apps/*`,
  `@autologger/contract`, `@nrvo/knowledge` or another module (Biome enforces it). The
  variant links modules (e.g. a speaker's wiki page) through its hosts.
- **Anything outside the nine tables goes through `transcriptsHost()`**: source/space access,
  recording offsets, show transcription settings, import checks, realtime, embedding timestamps.
  Plain ids in, plain values out. Need more? Add a host function, implement it in
  `apps/autologger/server/src/transcripts.ts`, add it to the fake host (`src/host.test.ts`).
- **Every transcript read or write calls `ensureMigrated` first and every write takes
  `lockTranscript`** (per-session advisory lock), then `resolveTranscript` and
  `publishTranscript`.
- **Writes are change-logged**: `ctx.record` with before/after (`transcript_edit`,
  `session_speaker`, `stt_run`, `speaker_voiceprint`: never with the embedding, and a forget is
  never undone); runs are never edited, only activated.
- **Op descriptions are agent documentation**; MCP tool names are a public API.
- Erasable TypeScript only; relative imports end in `.ts`. Raw SQL names tables unqualified
  (the variant's search_path includes `transcripts`) or schema-qualified.
- Schema changes: edit `src/schema.ts`, then `npx drizzle-kit generate` in `apps/autologger/server` and `apps/study/server`;
  never edit generated migrations.

## Testing

- `npm test -w @nrvo/transcripts`: core, words, rules, the TranscriptRun schema and the
  module against a fake host. No database.
- Ops against real Postgres: `apps/autologger/server/src/test` (transcriptV2, transcriptV2Undo,
  transcriptRules, transcriptImport, migrateTranscriptsV2, transcriptCleanup, retranscribe,
  sttIntegration, …) with your own `TEST_DATABASE_URL` (a feature lead's stack provides
  `test_database_url`): `npm test -w @autologger/server`.
- Study uses the module for its recordings: `npm test -w @nrvo/study-server`
  (`recordings.test.ts`, `sttProfile.test.ts`). A change to a wire type also runs
  `npm test -w @autologger/web` and `npm test -w @nrvo/study-web`.
