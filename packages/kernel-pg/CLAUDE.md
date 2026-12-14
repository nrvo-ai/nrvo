# @nrvo/kernel-pg — working notes for agents

What every module (media, transcripts, knowledge, documents), the shared web host
(`packages/host-node`) and every app (AutoLogger, Study) builds on. Design: `docs/developers/platform-modules.md`.

## Recipes

Each app registers its own scope kinds, change entities and job kinds; a module never registers
itself, it exports its definitions (`transcriptChangeEntities`, `documentChangeEntities`,
`wikiPageChangeEntity`) and each app registers them.

| Hook                 | AutoLogger (`apps/autologger/server/src`)  | Study (`apps/study/server/src`)                                               |
| -------------------- | ------------------------------------------ | ----------------------------------------------------------------------------- |
| scope kinds          | `core/authz.ts`                            | `scopes.ts`                                                                   |
| change entities      | `TABLES` in `ops/changes.ts`               | `registerChangeEntity` in `ops/index.ts`, `ops/study.ts`, `ops/recordings.ts` |
| `ChangeEntity` union | `apps/autologger/contract/src/entities.ts` | `kernel.ts`                                                                   |
| job kinds            | `JOB_KINDS` in `kernel.ts`                 | `JOB_KINDS` in `kernel.ts`                                                    |

- Read [recipes/scope-kind.md](recipes/scope-kind.md) when a new kind of thing needs access checks.
- Read [recipes/change-entity.md](recipes/change-entity.md) when agents write to a new table and the
  writes need undo.
- Read [recipes/job-kind.md](recipes/job-kind.md) when the worker must run a new kind of background job.
- Read [recipes/hook.md](recipes/hook.md) when kernel code itself must change (a new hook).
- A new table: `docs/developers/recipes/schema-change.md`; an ordinary op: `docs/developers/recipes/add-op.md`.

## What the kernel is (and isn't)

- **Is:** the ops registry (`defineOp`, `executeOp`, Ctx, Actor), errors, ids, the change-log
  writer and undo registry (`registerChangeEntity`, `revertChange`), scopes and authorization
  hooks (`registerScopeKind`, `requireScope`), the realtime bus (`publish`, `subscribe`,
  `scopeTopic`), the job queue (`claimJob` and friends, `useClaimPolicy`), the embedding client
  (`embed`), the migration runner (`@nrvo/kernel-pg/migrate`: `runMigrationsLocked`,
  `pendingMigrations`, `waitForMigrations`; the variant passes its folder and lock key), and the kernel tables in the `kernel` Postgres schema (`src/schema.ts`).
- **Isn't:** anything that names a product noun (show, session, course, wiki). Those live in
  modules and variants and reach the kernel through hooks. If you need one here, add a hook.
- `src/contract.ts` holds the wire types (RpcError, issues, Via); it must stay web-safe (zod
  only). `@autologger/contract` re-exports it.

## How a variant plugs in

- **Types:** augment `Register` (op inputs/outputs, db, bus messages, device) and `Names`
  (change entities, job kinds) with `declare module '@nrvo/kernel-pg'`. Example:
  `apps/autologger/server/src/kernel.ts`. `Names` is separate because the kernel tables' types use it and
  `Register.db` uses the tables; folding it into Register makes the types circular.
- **Runtime:** `configureKernel({ db, sqlClient, opInputs, inputAliases, changeHint,
  busSlimmer })` once when the db client exists (`inputAliases`: other names callers may use
  for input fields, alias → field; MCP tool schemas list them too), plus `registerScopeKind`, `registerChangeEntity`,
  `useClaimPolicy`, `useJobAnnouncer`, `configureEmbeddings`.

## Rules

- **Import nothing from `apps/*`, `@autologger/contract` or other variants.** Biome
  `noRestrictedImports` enforces it for `packages/kernel-pg/**`.
- **Process-ready:** everything a variant gives the kernel is a plain function or value; ops are
  JSON in and out. Don't let kernel code depend on a module's tables.
- **Foreign keys point down only:** module tables may reference kernel tables; kernel tables
  never reference module tables. Scope ids in `changes` and `jobs` are plain ids, and the
  variant deletes those rows when it deletes the scope.
- Raw SQL names kernel tables through Drizzle (`${jobs}`), which qualifies the schema; variant
  connections also put `kernel` on their search_path for their own raw SQL.
- Erasable TypeScript only (Node type stripping); relative imports end in `.ts`.
- Schema changes: edit `src/schema.ts`, then `npx drizzle-kit generate` in `apps/autologger/server` and `apps/study/server`
  (each app owns its migrations folder; see `docs/developers/recipes/schema-change.md`). Never edit generated migrations.

## Testing

- `npm test -w @nrvo/kernel-pg`: kernel hooks against a fake host (no database). Add a test
  here when you add a hook.
- The variant's ops tests (`apps/autologger/server/src/test`) exercise the kernel against real Postgres.
