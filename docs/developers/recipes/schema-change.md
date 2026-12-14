# Change the schema

For any new table, column, index, constraint or backfill in AutoLogger, Study, Factory or a module. Registering
undo or scopes for a new table: `packages/kernel-pg/CLAUDE.md`; the op that uses it:
[add-op.md](add-op.md). Read the owning package's `CLAUDE.md` before changing a module's tables.

Migrations are **generated**; never hand-edit them (this plugin's guard hook blocks it). The one
exception is a custom data migration (below).

## Where the table lives, and where to generate

| Tables in                                              | Generate (`npx drizzle-kit generate --name <short_name>`) in          |
| ------------------------------------------------------ | --------------------------------------------------------------------- |
| `apps/autologger/server/src/db/schema.ts` (AutoLogger) | `apps/autologger/server`                                              |
| `packages/kernel-pg/src/schema.ts`                     | `apps/autologger/server` **and** `apps/study/server`                  |
| `packages/knowledge/src/schema.ts`                     | `apps/autologger/server` **and** `apps/study/server`                  |
| `packages/transcripts/src/schema.ts`                   | `apps/autologger/server` **and** `apps/study/server`                  |
| `packages/media/src/schema.ts`                         | `apps/autologger/server` **and** `apps/study/server`                  |
| `packages/documents/src/schema.ts`                     | `packages/documents` (its own migrations; AutoLogger does not use it) |
| `apps/study/server/src/schema.ts`                      | `apps/study/server` (`npm run db:generate -w @nrvo/study-server`)     |
| `workers/factory/src/schema/{account,team}.ts`         | `workers/factory` (`npm run db:generate -w @nrvo/factory`; see below) |

`apps/autologger/server/drizzle.config.ts` reads only AutoLogger's `src/db/schema.ts`, which
re-exports the kernel and module tables; `apps/study/server/drizzle.config.ts` lists the kernel,
knowledge, media and transcripts schema files plus Study's own. A kernel or module change missed in
one of them leaves that app's database behind.

**Factory** (Workers, SQLite Durable Objects) is different. It has one migration set per kind of
object: `drizzle/account` (the account object: `src/schema/account.ts` plus
`packages/host/src/schema.ts` and `packages/kernel/src/schema.ts`) and `drizzle/team` (each team
object: `src/schema/team.ts` plus the kernel's); `npm run db:generate -w @nrvo/factory` generates
both. Each object applies its set itself when it starts (`migrateWithBaseline` from
`@nrvo/host`, in its `migrate()`); there is no migrate command. So a change to
`packages/host/src/schema.ts` or `packages/kernel/src/schema.ts` regenerates every Workers app's
sets, plus the host's and kernel's test sets (`npm run db:generate -w @nrvo/host`, `-w
@nrvo/kernel`). Objects made before the host and kernel tables were migrations (by the old DDL)
are upgraded by `migrateWithBaseline`, which marks the set's baseline as applied instead of
running it. `kernel-pg` changes never touch Factory. Timestamps on the Workers side are integer
milliseconds whose defaults are set by the app (`$defaultFn`), not by SQLite: a raw SQL insert
must set `created_at` and `updated_at` itself.

## Steps

1. Edit the schema file. Conventions:
   - text ids with a prefix from `newId('xyz')` (kernel `ids.ts`); `created_at`/`updated_at` via
     the local helpers; timestamps `withTimezone`, mode `'date'`.
   - foreign keys with explicit `onDelete` (`cascade` for owned rows, `set null` for
     authorship). Foreign keys point down only: module → kernel, never kernel → module.
   - enums as `text(..., { enum: [...] })`, not Postgres enums. Adding a value is TypeScript
     only; still run generate to confirm it produces no SQL.
   - full-text search: a generated `tsvector` column plus a GIN index (see the `search` column of `sessions` in `apps/autologger/server/src/db/schema.ts`).
   - every content table agents can write needs undo: a `TABLES` entry in
     `apps/autologger/server/src/ops/changes.ts`, or a module's exported change entity
     (`packages/kernel-pg/recipes/change-entity.md`). Generated columns are skipped automatically.
2. A **new table** in the kernel or a module (not a column): add it to the re-export list in
   `apps/autologger/server/src/db/schema.ts` (the `export { … } from '@nrvo/<package>/schema'`
   block of that package). The kernel's block is `from '@nrvo/kernel-pg'`, with no `/schema`.
   Without the re-export AutoLogger's drizzle-kit never sees the table. Study's
   config reads the package files directly, so it needs nothing.
3. Generate in every folder the table above names. Read the SQL it produced. A column that must
   be NOT NULL on existing data: add it nullable or with a default first. Moving a table between
   Postgres schemas prompts interactively ("renamed from …"); answer it, don't script around it.
4. Apply: `npm run db:migrate` (AutoLogger; the API also migrates on boot) and
   `npm run db:migrate -w @nrvo/study-server` when that set changed. Test databases migrate
   themselves. Factory needs no step: each object applies its set when it next starts.
5. Update the mappers and wire types: `apps/autologger/server/src/ops/map.ts` and
   `apps/autologger/contract/src/entities.ts` (AutoLogger), or the module's `src/contract/`; then every op
   that reads or writes the table.

## Data migrations (backfills)

To change existing rows rather than the schema: `npx drizzle-kit generate --custom --name
<change>` in the owning folder. It creates an empty `.sql` starting with
`-- Custom SQL migration file` plus its meta entry; write your SQL there (the hook allows it;
meta stays generated).

- Make it idempotent (e.g. `where col is null`): tests and reruns must not double-apply.
- Try it on a copy of the dev DB (`pg_dump … | psql` into a private database), note how many
  rows it touches, then drop the copy. Never run it against the shared dev database yourself; the
  API applies it on boot after merge.
- Add a test that seeds old-style rows and runs the migration's SQL.

Destructive changes (drop or rename a column or table): stop and confirm with the user first.
There is no down-migration.

## Verify

Your own `TEST_DATABASE_URL` (a feature lead's stack provides `test_database_url`):

1. `npm run typecheck`.
2. The tests of every app and package that owns or includes the table: AutoLogger's own table:
   `npm test -w @autologger/server`. A kernel or module table (both apps include it):
   `npm test -w @autologger/server` **and** `npm test -w @nrvo/study-server`, plus the package's
   own suite (`@nrvo/kernel-pg`, `@nrvo/knowledge`, `@nrvo/transcripts`, `@nrvo/media`). A Study
   table: `npm test -w @nrvo/study-server`. Documents (Study only): `npm test -w @nrvo/documents` and
   `npm test -w @nrvo/study-server`.
3. Report: tables and columns changed, migration files generated (one per app), rows a backfill
   touched on the copy, tests run.
