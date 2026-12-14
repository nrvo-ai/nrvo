# Add an import path for recordings

A new way for recordings to arrive (a podcast RSS feed, a Zoom or Drive link, a new local-helper
flow). Recordings are media's (`audio_segments`); the op that creates them and the job that
downloads them belong to the app, because they also touch sessions or spaces and jobs. Each app has
its own:

|                       | AutoLogger                                                                                                                                                       | Study                                                                                                                                          |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| op                    | `apps/autologger/server/src/ops/media.ts`                                                                                                                        | `apps/study/server/src/ops/recordings.ts`                                                                                                      |
| job handlers          | `apps/autologger/server/src/worker/handlers.ts`                                                                                                                  | `apps/study/server/src/recordingJobs.ts` (`runYoutubeImport`, `runTranscribe`), mapped in `worker.ts`                                          |
| job kinds             | `JOB_KINDS` in `apps/autologger/server/src/kernel.ts`                                                                                                            | `JOB_KINDS` in `apps/study/server/src/kernel.ts`                                                                                               |
| origin of a recording | `origin` enum of `audio_segments` (`packages/media/src/schema.ts`: `recorded`, `file`, `youtube`) and `MediaSource` (`apps/autologger/contract/src/entities.ts`) | `kind` enum of `recordings` (`apps/study/server/src/schema.ts`: `youtube`, `file`) and `kind` in `apps/study/server/src/recordingsContract.ts` |

Pick the app (or both) that should offer the path; the downloader and storage steps are shared.

## Steps

1. **Origin.** A new value goes in the enum of the app that offers it (table above). For
   AutoLogger it is the module's `audio_segments` enum, so it reaches Study's database too:
   **regenerate both apps' migrations** (`npx drizzle-kit generate` in `apps/autologger/server`,
   `npm run db:generate -w @nrvo/study-server`; `docs/developers/recipes/schema-change.md`). TypeScript-only enum
   changes produce no SQL; run generate to confirm.
2. **Downloader.** Tool code (a CLI wrapper, an HTTP fetch) goes in `packages/media/src/` next to
   `youtube.ts`, with its settings in `MediaSettings` (`src/config.ts`) and the env mapping in the
   app (AutoLogger: `apps/autologger/server/src/media.ts`; Study: the `configureMedia` call in
   `apps/study/server/src/recordings.ts`). The module never reads `process.env`.
3. **Storage.** Store under `recordingKeyFor(sessionId, recordingId, ext)` (`src/keys.ts`) with
   `@nrvo/kernel-pg/storage` (`putObjectFromFile`; `presignUploadTarget` for browser
   multipart uploads). Keys stay inside the source's prefix so a delete and the sweep find them.
4. **Op and job.** An op in the app's ops file (`docs/developers/recipes/add-op.md`: authorize with the app's
   wrapper, record the change, agent-quality description) that enqueues a job:
   - Add the kind to the app's `JOB_KINDS` (table above) and register its handler.
   - AutoLogger: enqueue with `enqueueJob` (`apps/autologger/server/src/media/jobs.ts`) and handle
     it in `worker/handlers.ts`.
   - Study: `enqueueJob` is in `apps/study/server/src/worker.ts`; the handler goes in
     `recordingJobs.ts` and the `HANDLERS` map in `worker.ts` (add the kind to `RECORDING_KINDS`
     too if it is a recording job).
   - In the handler, insert the recording with `nextSegmentSlot` under the source's lock, then queue
     `transcribe` (and AutoLogger's `waveform`) as the YouTube import does.
5. **Deletes.** Only through `deleteRecordings`. Abandoned uploads are swept by
   `apps/autologger/server/src/worker/sweep.ts`; nothing extra if you kept the key layout.
6. **Tests.** An ops-level test in the app's tests (AutoLogger: `apps/autologger/server/src/test`;
   Study: `apps/study/server/src/recordings.test.ts`) with storage and the downloader mocked (see
   the module's CLAUDE.md); never hit the network. Check `media.list`, `jobs.list`, and that a
   source delete leaves no rows (`mediaCleanup.test.ts`).
7. **Importer.** If the local helper (`apps/autologger/importer/autologger-import.mjs`) should offer
   the new path, update it and run `npm test -w @autologger/importer`.

## Other module changes

A new host need: add it to `MediaHost` (`src/host.ts`), implement it in
`apps/autologger/server/src/media.ts` and Study's `studyMediaHost`
(`apps/study/server/src/recordings.ts`), and add it to the fake host (`src/media.test.ts`). A new
object kind: a new key function in `src/keys.ts` and the matching prefix in
`apps/autologger/server/src/storageKeys.ts`; never change an existing key shape.

## Verify

Your own `TEST_DATABASE_URL` (a feature lead's stack provides `test_database_url`):

- `npm test -w @nrvo/media`
- `npm test -w @autologger/server` and `npm test -w @nrvo/study-server` (the module and its
  schema are shared, so run both even when only one app gets the op)
- `npm test -w @autologger/web` and `npm test -w @nrvo/study-web` when a contract type changed
- `npm test -w @autologger/importer` if the helper changed
- `npm run typecheck` and `npm run lint`
- a diff of the MCP tool list if you added ops (`nrvo-dev:architecture-reviewer` does it)

Report: the new origin, op, job kind, migrations regenerated in both apps, which tests ran.
