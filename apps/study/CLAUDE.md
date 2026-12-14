# apps/study — working notes for agents

Study is the second app on Nrvo (the kernel and modules in `packages/`): a space (a research topic
or a course) collects trusted documents, agents build a cited wiki from them, and approved skill
and agent pages ship as a Claude Code plugin. Design: `apps/study/docs/study-variant.md`; running it:
`apps/study/docs/study.md`; measuring `wiki_search` and `documents_find` before and after a ranking
change: `apps/study/docs/retrieval-eval.md`.

## Layout

```
server/   @nrvo/study-server — API, worker, migrations, seed (Node type stripping)
  src/kernel.ts    Register/Names augmentation, configureKernel, job kinds
  src/scopes.ts    team / space / recording scope kinds (team role → space access)
  src/hosts.ts     DocumentsHost + KnowledgeHost (Study's knowledge config and extensions)
  src/recordings.ts  MediaHost + TranscriptsHost: a recording (rec_…) is the modules' source;
                   the import trust rule, transcription status, deletes, storage keys
  src/recordingJobs.ts  worker: youtube_import (yt-dlp) and transcribe (apps/stt only)
  src/sttProfile.ts  the per-space stt vocabulary profile and per-job session terms
  src/ops/recordings.ts  recordings.* ops (the transcript ones wrap the transcripts module's
                   definitions from @nrvo/transcripts/ops/definitions)
  src/github.ts    export push: GitHub App token via GIT_CONFIG_* env, else a local bare repo
  src/ops/         Study's own ops (me, teams, spaces, tokens, changes, jobs); index.ts registers all
  src/contract.ts  op inputs/outputs (web-safe; the web app imports it)
  drizzle/         Study's own migration set (kernel + knowledge + media + transcripts + study)
web/      @nrvo/study-web — Vite + React on @nrvo/ui with Study's adapter (own CLAUDE.md)
scripts/rpc.mjs   call one op over HTTP with a bearer token (headless agent runs)
```

Agent workflows live in the repo's plugins: the research-wiki and survey skills and their agents in
`plugins/study`, running Study locally in `nrvo-dev:stack` (`study.md`).

## Rules

- **Never import `apps/autologger/server`, `apps/autologger/web` or `@autologger/contract`** (AutoLogger's). Biome
  enforces it. Code both variants need moves into a package (`@nrvo/host-node`, the kernel, a
  module) in its own commit, with AutoLogger byte-identical (diff `listOps`, run its suite).
- Study vocabulary in new code and descriptions: space, source, document. Module wire fields keep
  their names (`showId` is a space id in knowledge ops; callers may pass `spaceId` instead,
  through the kernel's `inputAliases` in `server/src/kernel.ts`).
- **Trust decisions are human**: `sources.save`, `documents.approve/reject/withdraw`,
  `recordings.approve/reject/delete`, `wiki.approve`, `knowledge.export`, `spaces.update` stay
  web-only. Agents propose (`documents.propose`, `spaces.proposeSource`) and import recordings,
  which are approved only from a primary/reputable `youtube_channel` allowlist entry
  (`decideImport` in src/recordings.ts), and documents, approved only when a primary/reputable
  `domain` entry names the URL explicitly (`agentApproval` in src/hosts.ts); everything else an
  agent brings in is `proposed`.
- **Recordings are the source.** Media's `audio_segments.session_id`, the transcripts module's
  `session_id` columns, `jobs.session_id` and wiki citations (`@rec_…:start-end`) all hold the
  recording id; there is no session table. Transcription goes only through apps/stt (`STT_URL`),
  fast by default; there is no Deepgram path.
- Ops: authorize with `requireSpace` (missing access → not_found), record writes with before/after
  snapshots, descriptions written for an agent.
- Schema: edit `server/src/schema.ts` (or a module's schema), then `npm run db:generate -w
  @nrvo/study-server`. A kernel or shared-module schema change also regenerates AutoLogger's
  (`npx drizzle-kit generate` in `apps/autologger/server`); the documents module has its own
  migrations (`packages/documents/drizzle`). Never edit generated migrations.
- Erasable TypeScript only on the server; relative imports end in `.ts`.
- Read [../../docs/developers/recipes/add-op.md](../../docs/developers/recipes/add-op.md) (section
  "Study") when you add or change an op and
  [../../docs/developers/recipes/schema-change.md](../../docs/developers/recipes/schema-change.md)
  for a table or column.

## Testing

`npm test -w @nrvo/study-server`: real Postgres in a sibling database of
`TEST_DATABASE_URL` (`<name>_study`, created when missing) — never AutoLogger's test database.
The research flow test fetches from a local fixture server (no internet). `recordings.test.ts`
mocks yt-dlp (`packages/media/src/youtube.ts`) and storage, and runs a fake apps/stt on a local
port: never download from YouTube or call a real stt in tests.
