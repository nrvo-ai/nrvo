# Register a scope kind (access to a new kind of thing)

A scope kind says how to find a thing by id and who may read, write or manage it. Ops authorize
with `requireScope`; a missing scope and a scope the actor can't read both answer `not_found`.
Scope kinds are per app: AutoLogger in `apps/autologger/server/src/core/authz.ts`, Study in
`apps/study/server/src/scopes.ts` (`team`, `space`). A module's scope names come from its
config (`scopes` in `configureKnowledge`), never from the module registering them.

1. In the app's scope file:

   ```ts
   registerScopeKind<Row>('course', {
     label: 'Course',                        // "Course not found."
     resolve: async (ctx, id) => row ? { teamId, parent: { kind: 'team', id: teamId }, row } : null,
     access: async (ctx, { row }) => 'read' | 'write' | 'manage' | null,
     denied: (need) => 'Only the teacher can change this course.',
   });
   ```
2. Ops authorize with `requireScope(ctx, { kind: 'course', id }, 'write')`, or the app's wrapper
   (AutoLogger `requireShow` / `requireSession` / `requireTeamRole`; Study `requireSpace`).
3. Test the kind through the app's ops tests. Touch the fake host in
   `packages/kernel-pg/src/kernel.test.ts` only if the kernel's own behaviour changed.

## Verify

Your own `TEST_DATABASE_URL` (a feature lead's stack provides `test_database_url`) for the app
suites:

- `npm test -w @nrvo/kernel-pg`
- `npm test -w @autologger/server` when AutoLogger registers the kind
- `npm test -w @nrvo/study-server` when Study registers it
- `npm run typecheck` and `npm run lint` (Biome enforces the kernel's import rules)

Report what was registered where and which tests ran.
