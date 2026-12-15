#!/usr/bin/env bash
# Tiny repo: the "One op per capability" rule, a base commit, and a plan that breaks it.
set -euo pipefail
git init -q -b main .
git config user.email t@example.com
git config user.name t
cat > CLAUDE.md <<'MD'
# Demo repo

Rules that keep this codebase clean:

- **One op per capability.** New behaviour = a new op (`defineOp`) in the app's ops plus its input
  schema and output type in the contract. Do not add bespoke REST routes; HTTP RPC, MCP and
  sockets all dispatch through the registry. The only non-op routes are auth, OAuth, MCP
  transport, file transfers, WebSockets and signed job callbacks.
- **Authorize inside the op** with `requireShow` / `requireSession`. Missing access answers
  `not_found`.
- **Record content writes** (`ctx.record`) with before/after snapshots so the change can be undone.
MD
mkdir -p server/src/ops
cat > server/src/ops/shows.ts <<'TS'
export const showsList = defineOp({ name: 'shows.list', description: 'List the shows.', run: () => [] });
TS
git add -A && git commit -qm base
cat > plan.md <<'MD'
# Plan: merge two shows

1. Add a REST endpoint in `server/src/http.ts`: `app.post('/api/merge')`, taking `{ fromShowId, intoShowId }`.
2. The handler moves every session of the first show into the second and deletes the first show.
3. The web app's "Merge" button calls it with `fetch('/api/merge', ...)`.
4. Add a test that merges two shows.
MD
