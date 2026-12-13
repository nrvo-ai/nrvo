// Each case is a real `git push` to a local bare remote, with core.hooksPath on this folder and a
// stub Biome that fails when a file contains LINT_ERROR.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const HOOKS = import.meta.dirname;
const env = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' };
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'NRVO_SKIP_LINT']) delete env[key];

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const git = (cwd, ...args) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=t',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=',
      ...args,
    ],
    { cwd, env, stdio: 'pipe' },
  );

const commit = (cwd, file, text) => {
  writeFileSync(join(cwd, file), text);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', file);
};

const push = (cwd, args, extra = {}) =>
  spawnSync('git', ['-c', `core.hooksPath=${HOOKS}`, 'push', '-q', 'origin', ...args], {
    cwd,
    env: { ...env, ...extra },
    encoding: 'utf8',
  });

const STUB = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const bad = [];
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (fs.readFileSync(p, 'utf8').includes('LINT_ERROR')) bad.push(p);
  }
};
walk(process.cwd());
for (const p of bad) console.log(p + ' lint/stub LINT_ERROR');
process.exit(bad.length ? 1 : 0);
`;

function installBiome(dir, version) {
  const bin = join(dir, 'node_modules', '.bin');
  const pkg = join(dir, 'node_modules', '@biomejs', 'biome');
  mkdirSync(bin, { recursive: true });
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(bin, 'biome'), STUB);
  chmodSync(join(bin, 'biome'), 0o755);
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@biomejs/biome', version }));
}

// A repo with main pushed to a bare origin and feat/x checked out, changing b.mjs.
function setup({ biome = '2.6.8' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pre-push-'));
  roots.push(root);
  const repo = join(root, 'repo');
  git(root, 'init', '-q', '--bare', '-b', 'main', 'remote.git');
  git(root, 'init', '-q', '-b', 'main', 'repo');
  writeFileSync(join(repo, 'biome.json'), '{}\n');
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n');
  const lock = { packages: { 'node_modules/@biomejs/biome': { version: '2.6.8' } } };
  writeFileSync(join(repo, 'package-lock.json'), JSON.stringify(lock));
  writeFileSync(join(repo, 'a.mjs'), 'export const a = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'remote', 'add', 'origin', join(root, 'remote.git'));
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'checkout', '-qb', 'feat/x');
  commit(repo, 'b.mjs', 'export const b = 1;\n');
  if (biome) installBiome(repo, biome);
  return { root, repo };
}

test('a clean push passes', () => {
  const { repo } = setup();
  assert.equal(push(repo, ['feat/x']).status, 0);
});

test('a lint error blocks the push', () => {
  const { repo } = setup();
  commit(repo, 'b.mjs', 'LINT_ERROR\n');
  const r = push(repo, ['feat/x']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /b\.mjs lint\/stub LINT_ERROR/);
  assert.match(r.stderr, /`npm run lint` fails, so CI would fail too/);
});

test('a delete-only push passes', () => {
  const { repo } = setup();
  assert.equal(push(repo, ['feat/x']).status, 0);
  commit(repo, 'b.mjs', 'LINT_ERROR\n');
  assert.equal(push(repo, [':feat/x']).status, 0);
});

test('without Biome the push passes with a notice', () => {
  const { repo } = setup({ biome: null });
  commit(repo, 'b.mjs', 'LINT_ERROR\n');
  const r = push(repo, ['feat/x']);
  assert.equal(r.status, 0);
  assert.match(r.stderr, /lint not checked: run npm ci/);
});

test('NRVO_SKIP_LINT=1 skips the check', () => {
  const { repo } = setup();
  commit(repo, 'b.mjs', 'LINT_ERROR\n');
  assert.equal(push(repo, ['feat/x'], { NRVO_SKIP_LINT: '1' }).status, 0);
});

test('an uncommitted edit to a file the branch changes blocks', () => {
  const { repo } = setup();
  writeFileSync(join(repo, 'b.mjs'), 'export const b = 2;\n');
  const r = push(repo, ['feat/x']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /b\.mjs/);
  assert.match(r.stderr, /commit or stash/);
});

test('an uncommitted edit to a file the branch does not change passes', () => {
  const { repo } = setup();
  writeFileSync(join(repo, 'a.mjs'), 'export const a = 2;\n');
  assert.equal(push(repo, ['feat/x']).status, 0);
});

test("a linked worktree uses the main checkout's Biome only at the lockfile's version", () => {
  const { root, repo } = setup({ biome: '2.6.7' });
  const wt = join(root, 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/y', wt);
  commit(wt, 'b.mjs', 'LINT_ERROR\n');
  const mismatched = push(wt, ['feat/y']);
  assert.equal(mismatched.status, 0);
  assert.match(mismatched.stderr, /lint not checked: run npm ci/);
  installBiome(repo, '2.6.8');
  commit(wt, 'c.mjs', 'LINT_ERROR\n'); // something new to push, or git skips the hook
  const matched = push(wt, ['feat/y']);
  assert.equal(matched.status, 1);
  assert.match(matched.stderr, /LINT_ERROR/);
});
