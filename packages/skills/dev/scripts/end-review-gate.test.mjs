import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readSettings, worktreeSettingsPath, writeSettings } from './lib/settings.mjs';

const GATE = fileURLToPath(new URL('./end-review-gate.mjs', import.meta.url));

const git = (dir, ...args) =>
  execFileSync(
    'git',
    ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args],
    { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();

// A linked worktree of a throwaway repo (the gate only acts in linked worktrees).
function repo({ settings, extraCommits = 0 } = {}) {
  const main = mkdtempSync(join(tmpdir(), 'gate-'));
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = git(main, 'rev-parse', 'HEAD');
  const dir = `${main}-wt`;
  git(main, 'worktree', 'add', '-q', '-b', 'feat/x', dir);
  for (let i = 0; i < extraCommits; i++) git(dir, 'commit', '-q', '--allow-empty', '-m', `c${i}`);
  const head = git(dir, 'rev-parse', 'HEAD');
  if (settings) {
    writeSettings(
      worktreeSettingsPath(dir),
      { feature: 'x', status: 'reviewing', worktree: dir, ...settings({ base, head }) },
      'brief\n',
    );
  }
  return { dir, base, head };
}

function run(payload, input = JSON.stringify(payload)) {
  const t = Date.now();
  const r = spawnSync('node', [GATE], { input, encoding: 'utf8' });
  return { ...r, ms: Date.now() - t };
}

const lead = (dir) => ({
  agent_type: 'nrvo-dev:feature-lead',
  cwd: dir,
  hook_event_name: 'SubagentStop',
});
const data = (dir) => readSettings(worktreeSettingsPath(dir)).data;

test('ignores other agents', () => {
  const { dir } = repo({ extraCommits: 1, settings: () => ({ end_reviewed: null }) });
  for (const agent_type of ['nrvo-dev:qa', 'qa', undefined]) {
    const r = run({ ...lead(dir), agent_type });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  }
  assert.equal(data(dir).gate_blocks, undefined);
  rmSync(dir, { recursive: true, force: true });
});

test('ignores missing settings, bad payloads and non-git dirs', () => {
  const { dir } = repo({ extraCommits: 1 });
  const plain = mkdtempSync(join(tmpdir(), 'gate-plain-'));
  for (const r of [
    run(lead(dir)),
    run(lead(plain)),
    run({ agent_type: 'feature-lead' }),
    run(null, 'not json'),
    run(null, ''),
  ]) {
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  }
  rmSync(dir, { recursive: true, force: true });
  rmSync(plain, { recursive: true, force: true });
});

test('ignores unreadable settings', () => {
  const { dir } = repo({ extraCommits: 1 });
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(worktreeSettingsPath(dir), '---\n: : :\n  bad\n---\n');
  const r = run(lead(dir));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  rmSync(dir, { recursive: true, force: true });
});

test('blocks unreviewed commits', () => {
  const { dir } = repo({ extraCommits: 2, settings: () => ({ end_reviewed: null }) });
  const r = run(lead(dir));
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /Commits after the end review/);
  assert.match(out.reason, /status: blocked/);
  assert.equal(data(dir).gate_blocks, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('blocks commits after end_reviewed, for the bare agent name too', () => {
  const { dir, head } = repo({ extraCommits: 1, settings: () => ({ end_reviewed: null }) });
  const s = readSettings(worktreeSettingsPath(dir));
  writeSettings(worktreeSettingsPath(dir), { ...s.data, end_reviewed: head });
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'after review');
  const r = run({ ...lead(dir), agent_type: 'feature-lead', cwd: join(dir, '.claude') });
  assert.equal(JSON.parse(r.stdout).decision, 'block');
  rmSync(dir, { recursive: true, force: true });
});

test('lets through after two blocks and marks blocked', () => {
  const { dir } = repo({
    extraCommits: 1,
    settings: () => ({ end_reviewed: null, gate_blocks: 2 }),
  });
  const r = run(lead(dir));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(data(dir).status, 'blocked');
  rmSync(dir, { recursive: true, force: true });
});

test('passes when reviewed and resets the counter', () => {
  const { dir } = repo({
    extraCommits: 2,
    settings: ({ head }) => ({ end_reviewed: head, gate_blocks: 1 }),
  });
  const r = run(lead(dir));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(data(dir).gate_blocks, 0);
  assert.equal(data(dir).status, 'reviewing');
  rmSync(dir, { recursive: true, force: true });
});

test('does not block when no base ref can be found', () => {
  const { dir } = repo({ extraCommits: 1, settings: () => ({ end_reviewed: 'deadbeef' }) });
  const r = run(lead(dir));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  rmSync(dir, { recursive: true, force: true });
});

test('runs fast', () => {
  const { dir } = repo({ extraCommits: 1, settings: () => ({ end_reviewed: null }) });
  const r = run(lead(dir));
  assert.ok(r.ms < 1000, `took ${r.ms} ms`);
  rmSync(dir, { recursive: true, force: true });
});

test('does nothing in the main checkout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-main-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'more');
  writeSettings(worktreeSettingsPath(dir), { status: 'reviewing', end_reviewed: null }, 'b\n');
  const r = run(lead(dir));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(data(dir).gate_blocks, undefined);
  rmSync(dir, { recursive: true, force: true });
});
