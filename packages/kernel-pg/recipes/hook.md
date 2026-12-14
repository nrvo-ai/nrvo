# Add a kernel hook

Only when no existing hook fits (`configureKernel`, `registerScopeKind`, `registerChangeEntity`,
`useClaimPolicy`, `useJobAnnouncer`, `configureEmbeddings`). Keep it noun-free and process-ready
(plain functions and values), add a test in `packages/kernel-pg/src/kernel.test.ts`, and wire it
from both apps (`apps/autologger/server/src/kernel.ts` and `apps/study/server/src/kernel.ts`),
so neither app's behaviour changes by accident.

## Verify

Your own `TEST_DATABASE_URL` (a feature lead's stack provides `test_database_url`):

- `npm test -w @nrvo/kernel-pg`
- `npm test -w @autologger/server` and `npm test -w @nrvo/study-server` (both apps wire the hook)
- `npm run typecheck` and `npm run lint` (Biome enforces the kernel's import rules)

Report the hook, who wires it and which tests ran.
