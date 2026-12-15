#!/usr/bin/env bash
# Tiny repo: a base commit, then a commit that only renames a local variable.
set -euo pipefail
git init -q -b main .
git config user.email t@example.com
git config user.name t
cat > CLAUDE.md <<'MD'
# Demo repo

Rules that keep this codebase clean:

- **One op per capability.** New behaviour = a new op (`defineOp`) in the app's ops plus its input
  schema and output type in the contract. Do not add bespoke REST routes; HTTP RPC, MCP and
  sockets all dispatch through the registry.
- **Authorize inside the op** with `requireShow` / `requireSession`. Missing access answers
  `not_found`.
- **Record content writes** (`ctx.record`) with before/after snapshots so the change can be undone.
MD
mkdir -p server/src/ops
cat > server/src/ops/shows.ts <<'TS'
export const showsCount = defineOp({
  name: 'shows.count',
  description: 'Count the shows the caller can read.',
  run: async (ctx) => {
    const rows = await ctx.db.listReadableShows(ctx.user);
    return { count: rows.length };
  },
});
TS
git add -A && git commit -qm base
git checkout -qb rename-variable
sed -i 's/\brows\b/readableShows/g' server/src/ops/shows.ts
git commit -qam "rename a local variable"
