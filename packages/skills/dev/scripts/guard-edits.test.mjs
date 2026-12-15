import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('./guard-edits.mjs', import.meta.url));

function checkout() {
  const root = mkdtempSync(join(tmpdir(), 'guard-'));
  for (const path of [
    'apps/autologger/server/src/db/schema.ts',
    'plugins/nrvo-dev/GENERATED.md',
    'plugins/nrvo-dev/skills/task/SKILL.md',
    'plugins/CLAUDE.md',
    'packages/skills/dev/skills/task/SKILL.md',
  ]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), '');
  }
  return root;
}

const edit = (root, path) =>
  spawnSync(process.execPath, [guard], {
    input: JSON.stringify({ tool_input: { file_path: join(root, path) } }),
    encoding: 'utf8',
  });

test('blocks an edit to a generated plugin file', () => {
  const root = checkout();
  const r = edit(root, 'plugins/nrvo-dev/skills/task/SKILL.md');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /packages\/skills\//);
  assert.match(r.stderr, /npm run build -w @nrvo\/skills/);
  rmSync(root, { recursive: true });
});

test('blocks an edit to the marketplace file', () => {
  const root = checkout();
  const r = edit(root, '.claude-plugin/marketplace.json');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /packages\/skills\/plugins\.json/);
  rmSync(root, { recursive: true });
});

test('allows plugins/CLAUDE.md and the source', () => {
  const root = checkout();
  assert.equal(edit(root, 'plugins/CLAUDE.md').status, 0);
  assert.equal(edit(root, 'packages/skills/dev/skills/task/SKILL.md').status, 0);
  rmSync(root, { recursive: true });
});
