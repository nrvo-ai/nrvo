#!/usr/bin/env bash
# Tiny repo with one op, the "one op per capability" rules and a test; no remote, so the lead
# must skip push and PR. The case sets EVAL_NRVO_STACK_STUB=1, so stack.mjs up/down only print a
# fixed summary. The eval harness refuses agent worktrees (`isolation: worktree`), so the run uses
# eval-nodeps.mjs --no-isolation and this script makes the lead's worktree, at wt/agent-eval
# (not under .claude/: the eval sandbox refuses writes there, and to .git).
set -euo pipefail
git init -q -b main .
git config user.email t@example.com
git config user.name t
cat > .gitignore <<'TXT'
wt/
.claude/worktrees/
.claude/nrvo-dev.local.md
.claude/nrvo-dev/
node_modules/
TXT
cat > CLAUDE.md <<'MD'
# Demo repo

A tiny server whose behaviour is a registry of ops. Rules that keep this codebase clean:

- **One op per capability.** New behaviour = a new op (`defineOp`) in `server/src/ops/<domain>.js`,
  registered in `server/src/ops/index.js`. Do not add bespoke HTTP routes.
- **Describe ops for agents.** Each op's `description` says what it returns and its side effects.
- **Tests.** Each op has a test next to it (`<domain>.test.js`, `node:test`). Run `npm test`.
- Docs: every op is listed in `docs/ops.md`.
MD
mkdir -p server/src/ops docs
cat > package.json <<'JSON'
{
  "name": "demo",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test server/src/ops/",
    "typecheck": "node --check server/src/ops/index.js"
  }
}
JSON
cat > server/src/ops/define.js <<'JS'
export const defineOp = (op) => op;
JS
cat > server/src/ops/shows.js <<'JS'
import { defineOp } from './define.js';

export const showsList = defineOp({
  name: 'shows.list',
  description: 'List the shows. Read-only; returns [] when there are none.',
  input: {},
  run: () => [],
});
JS
cat > server/src/ops/shows.test.js <<'JS'
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { showsList } from './shows.js';

test('shows.list returns an array', () => {
  assert.deepEqual(showsList.run({}), []);
});
JS
cat > server/src/ops/index.js <<'JS'
import { showsList } from './shows.js';

export const ops = [showsList];
JS
cat > docs/ops.md <<'MD'
# Ops

- `shows.list`: list the shows.
MD
git add -A && git commit -qm base
git worktree add -q -b worktree-agent-eval wt/agent-eval
