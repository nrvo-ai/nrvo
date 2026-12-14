# Register a change-log entity (undo for a new table)

Every content write agents can make is recorded with `ctx.record` and undone through
`changes.revert`. A new table needs an entity registered in each app that mounts its ops.

1. Add the name to the app's `ChangeEntity` union (AutoLogger:
   `apps/autologger/contract/src/entities.ts`; Study: `apps/study/server/src/kernel.ts`). It reaches
   the kernel through `Names.changeEntity` in the app's `kernel.ts`.
2. Register it once at module load.
   - AutoLogger: a `TABLES` entry in `apps/autologger/server/src/ops/changes.ts`
     (`{ table, live, rebuilds?, ...options }`; `live` is what session clients refetch after an undo).
   - Study: `registerChangeEntity('note', { table: schema.notes, ...options })` in
     `apps/study/server/src/ops/` (`study.ts` registers `space` and `space_proposals`,
     `recordings.ts` `recording`). `ops/index.ts` registers the modules' entities: the documents
     module's `documentChangeEntities` (`document`, `document_triage`, `doc_source`), the knowledge
     module's `wikiPageChangeEntity` (`wiki_page`), `wiki_gate_result` and `wiki_approval`, and the
     transcripts module's (`transcript_edit`, `session_speaker`, `transcript_segment`,
     `speaker_voiceprint`, `stt_run`), with an `afterRevert` that rebuilds the transcript.

   Options (`ChangeEntityDef` in `packages/kernel-pg/src/changes.ts`):
   - `softDelete`, `reindex` (rebuild derived rows after restore);
   - `fields` (+ `fieldsMovedMessage`): an update snapshots only these columns, or some of them
     (shows.update snapshots just the settings it changed); undo writes back the ones in the
     change's snapshot and refuses when they moved on. Two entities may share a table
     (`show_transcription` and `show_settings` on `shows`) to tell kinds of change apart;
   - `beforeRevert` (locks, refusals), `afterRevert` (realtime messages, rebuilds), or a full
     `revert` when a row snapshot can't express the undo (e.g. a clock change).
3. Write with `ctx.record({ entity: 'note', entityId, kind, summary, before, after, … })` inside
   the op's transaction, using `snapshot(row)`.
4. Test: write, `changes.revert`, check the row is back and that a second revert redoes it.

## Verify

Your own `TEST_DATABASE_URL` (a feature lead's stack provides `test_database_url`):

- `npm test -w @nrvo/kernel-pg`
- `npm test -w @autologger/server` and/or `npm test -w @nrvo/study-server`, for every app that
  registers the entity (a module's entity is registered by both apps that mount it)
- `npm run typecheck` and `npm run lint`

Report the entity, where it was registered and which tests ran.
