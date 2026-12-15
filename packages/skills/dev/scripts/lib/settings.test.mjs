import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  dataDir,
  mainSettings,
  readSettings,
  repoRootOf,
  worktreeSettingsPath,
  writeSettings,
} from './settings.mjs';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'nrvo-settings-')));

test('round-trips frontmatter and body', () => {
  const file = join(tmp(), 'a', 'nrvo-dev.local.md');
  const data = {
    feature: 'x',
    ports: { autologger_api: 20000 },
    review: { plan: true, max_fix_rounds: 2 },
  };
  writeSettings(file, data, '# Brief\n');
  const back = readSettings(file);
  assert.deepEqual(back.data, data);
  assert.equal(back.body.trim(), '# Brief');
  assert.equal(readSettings(join(tmp(), 'missing.md')), null);
});

test('round-trips nested maps, lists and escaped quotes', () => {
  const file = join(tmp(), 'n.md');
  const data = {
    e: { allocations: { f1: { a: 1, b: null } }, n: [1, [2, 3]], q: { s: 'say "hi: you", ok' } },
    top: { l: [{ x: 1 }, { y: [2] }] },
    path: 'C:\\dir\\"x"',
  };
  writeSettings(file, data);
  assert.deepEqual(readSettings(file).data, data);
});

test('reads inline maps and lists', () => {
  const file = join(tmp(), 's.md');
  writeFileSync(
    file,
    '---\nports: { a: 1, b: 2 }\nlist: [x, "y z", 3]\nname: "quoted: yes"\nempty: null\n---\nbody\n',
  );
  assert.deepEqual(readSettings(file).data, {
    ports: { a: 1, b: 2 },
    list: ['x', 'y z', 3],
    name: 'quoted: yes',
    empty: null,
  });
});

test('mainSettings creates defaults', () => {
  const root = tmp();
  const s = mainSettings(root);
  assert.equal(s.port_range, '20000-20999');
  assert.equal(s.max_parallel_features, 3);
  assert.equal(s.review.max_fix_rounds, 2);
  assert.equal(s.apps, undefined, 'no user container settings');
  assert.ok(existsSync(join(root, '.claude', 'nrvo-dev.local.md')));
  assert.deepEqual(mainSettings(root), s);
});

test('worktreeSettingsPath', () => {
  assert.equal(worktreeSettingsPath('/w/agent-1'), '/w/agent-1/.claude/nrvo-dev.local.md');
});

test('repoRootOf in a worktree', () => {
  const root = tmp();
  const git = (...a) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'i');
  mkdirSync(join(root, '.claude', 'worktrees'), { recursive: true });
  git('worktree', 'add', '-q', '.claude/worktrees/agent-abc');
  assert.deepEqual(repoRootOf(root), { root, isWorktree: false, worktreeName: null });
  assert.deepEqual(repoRootOf(join(root, '.claude/worktrees/agent-abc')), {
    root,
    isWorktree: true,
    worktreeName: 'agent-abc',
  });
});

test('write is atomic', () => {
  const dir = tmp();
  writeSettings(join(dir, 'x.md'), { a: 1 });
  assert.deepEqual(readdirSync(dir), ['x.md']);
});

test('dataDir', () => {
  const old = process.env.CLAUDE_PLUGIN_DATA;
  delete process.env.CLAUDE_PLUGIN_DATA;
  assert.throws(
    () => dataDir(),
    /CLAUDE_PLUGIN_DATA is not set: run this through the nrvo-dev plugin/,
  );
  assert.equal(dataDir('/o'), '/o');
  process.env.CLAUDE_PLUGIN_DATA = '/d';
  assert.equal(dataDir(), '/d');
  if (old === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
  else process.env.CLAUDE_PLUGIN_DATA = old;
});
