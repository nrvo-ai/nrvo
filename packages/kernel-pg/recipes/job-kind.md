# Add a job kind (a background job)

1. Add it to the app's `JOB_KINDS` (`kernel.ts` in each app's server; it reaches the kernel
   through `Names.jobKind`) and give it a handler in the worker.
   - AutoLogger: `apps/autologger/server/src/worker/handlers.ts`.
   - Study: the `handlers` map in `apps/study/server/src/worker.ts` (typed
     `Record<JobKind, …>`, so a new kind will not compile without one). Study's job slots
     (`createSlots`, `RECORDING_KINDS`) reserve `STUDY_TRANSCRIBE_SLOTS` for long recording jobs
     (`youtube_import`, `transcribe`); a new long-running kind belongs in `RECORDING_KINDS` so it
     cannot starve document fetches. Add an `onFinalFailure` entry if a permanent failure must
     clean something up.
2. Enqueue rows in `jobs`.
   - AutoLogger: `enqueueJob` in `apps/autologger/server/src/media/jobs.ts`.
   - Study: `enqueueJob(db, { kind, spaceId, payload, actorId })` in
     `apps/study/server/src/hosts.ts`. Modules enqueue through their host (documents'
     `DocumentsHost.enqueue`, knowledge's `enqueueExport`); the Study hosts call `enqueueJob`.
3. Claim limits or a place in the order: AutoLogger extends its `useClaimPolicy` call
   (`kernel.ts`). Study passes a `skip` list of kinds to `claimJob` from its slots instead.
   Permanent failures throw `PermanentError` (no retry).

## Verify

Your own `TEST_DATABASE_URL` (a feature lead's stack provides `test_database_url`):

- `npm test -w @nrvo/kernel-pg`
- `npm test -w @autologger/server` and/or `npm test -w @nrvo/study-server` (Study's worker tests
  are in `apps/study/server/src/study.test.ts` and `recordings.test.ts`), for each app whose
  `JOB_KINDS` changed
- `npm run typecheck` and `npm run lint`

Report the kind, its handler and where it is enqueued.
