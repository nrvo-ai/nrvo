import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  allocateBlock,
  assertOurs,
  NotOursError,
  portIsFree,
  projectName,
  resourceNames,
} from './resources.mjs';
import { mainSettings, writeSettings } from './settings.mjs';

const fakeRepo = () => mkdtempSync(join(tmpdir(), 'nrvo-res-'));
const allFree = async () => true;
const liveWorktree = (repo, name) =>
  mkdirSync(join(repo, '.claude', 'worktrees', name), { recursive: true });

test('names', () => {
  const { project, ...rest } = resourceNames('agent-AbC.9', '/r/.claude/worktrees/agent-AbC.9');
  assert.match(project, /^nrvo-wt-agent-abc-9-[0-9a-f]{8}$/);
  assert.deepEqual(rest, {
    dbs: { autologger: 'wt_agent_abc_9_autologger', study: 'wt_agent_abc_9_study' },
    buckets: { autologger: 'wt-agent-abc-9-autologger', study: 'wt-agent-abc-9-study' },
    testDbs: ['wt_agent_abc_9_test', 'wt_agent_abc_9_test_study'],
  });
  const long = resourceNames('x'.repeat(100), '/r/x');
  assert.ok(long.project.length <= 48 && /^[a-z]/.test(long.project));
  assert.match(long.project, /-[0-9a-f]{8}$/, 'the hash survives truncation');
  for (const n of [...Object.values(long.dbs), ...long.testDbs]) assert.ok(n.length <= 63, n);
  for (const n of Object.values(long.buckets)) assert.ok(n.length <= 63, n);
  assert.throws(() => projectName('agent-x'), NotOursError, 'a project needs the path');
  assert.throws(() => projectName('agent-x', 'rel/agent-x'), NotOursError);
});

test('project names do not collide: same clean name, long names, the same worktree in two repos', () => {
  const at = (n, repo = '/r') => projectName(n, `${repo}/.claude/worktrees/${n}`);
  const three = ['foo_bar', 'foo-bar', 'foo.bar'].map((n) => at(n));
  assert.equal(new Set(three).size, 3, three.join(' '));
  const a = `${'y'.repeat(60)}-a`;
  const b = `${'y'.repeat(60)}-b`;
  assert.notEqual(at(a), at(b));
  assert.notEqual(at('agent-x', '/repo1'), at('agent-x', '/repo2'));
  assert.equal(at('agent-x'), at('agent-x'), 'stable');
  for (const p of [...three, at(a)]) assert.match(p, /^[a-z0-9][a-z0-9_-]*$/);
});

test('assertOurs accepts only the worktree project, databases and buckets', () => {
  const wt = { name: 'agent-x', path: '/r/.claude/worktrees/agent-x' };
  assert.doesNotThrow(() => assertOurs('project', projectName('agent-x', wt.path), wt));
  for (const p of [
    'autologger',
    'study',
    'nrvo-wt-agent-x',
    projectName('agent-y', '/r/.claude/worktrees/agent-y'),
    projectName('agent-x', '/other/.claude/worktrees/agent-x'),
    'nrvo-fixture-build-study',
  ])
    assert.throws(() => assertOurs('project', p, wt), NotOursError, p);
  assert.throws(
    () => assertOurs('project', projectName('agent-x', wt.path), { name: 'agent-x' }),
    NotOursError,
    'no path given',
  );
  assert.doesNotThrow(() => assertOurs('db', 'wt_agent_x_autologger', wt));
  assert.doesNotThrow(() => assertOurs('db', 'wt_agent_x_study', wt));
  assert.doesNotThrow(() => assertOurs('bucket', 'wt-agent-x-study', wt));
  assert.throws(() => assertOurs('db', 'wt_agent_x', wt), NotOursError);
  assert.throws(() => assertOurs('db', 'wt_agent_y_study', wt), NotOursError);
  assert.throws(() => assertOurs('bucket', 'wt-agent-y-study', wt), NotOursError);
  assert.throws(() => assertOurs('project', 'nrvo-wt-', {}), NotOursError);
});

test('assertOurs accepts only the worktree test databases', () => {
  assert.doesNotThrow(() => assertOurs('test_db', 'wt_agent_x_test', { name: 'agent-x' }));
  assert.doesNotThrow(() => assertOurs('test_db', 'wt_agent_x_test_study', { name: 'agent-x' }));
  for (const db of ['autologger_test', 'autologger_test_study', 'wt_agent_y_test', 'wt_agent_x'])
    assert.throws(() => assertOurs('test_db', db, { name: 'agent-x' }), NotOursError);
});

test('assertOurs refuses the user databases and buckets', () => {
  assert.throws(() => assertOurs('db', 'autologger', { name: 'agent-x' }), NotOursError);
  assert.throws(() => assertOurs('db', 'study', { name: 'agent-x' }), NotOursError);
  assert.throws(() => assertOurs('db', 'wt_agent_y', { name: 'agent-x' }), NotOursError);
  assert.throws(() => assertOurs('bucket', 'autologger', { name: 'agent-x' }), NotOursError);
  assert.throws(() => assertOurs('bucket', 'study', { name: 'agent-x' }), NotOursError);
  assert.throws(() => assertOurs('db', 'wt_', {}), NotOursError);
  assert.equal(new NotOursError('x').exitCode, 3);
  assert.equal(new NotOursError('x').name, 'NotOursError');
});

test('assertOurs refuses a PID not recorded or not running in the worktree', () => {
  const wt = { name: 'agent-x', path: '/nonexistent/wt/agent-x', pids: [] };
  assert.throws(() => assertOurs('pid', process.pid, wt), NotOursError);
  assert.throws(() => assertOurs('pid', process.pid, { ...wt, pids: [process.pid] }), NotOursError);
  assert.throws(() => assertOurs('pid', 1, { ...wt, pids: [1] }), NotOursError);
  // recorded, and the command line contains the worktree path
  const path = mkdtempSync(join(tmpdir(), 'nrvo-wt-'));
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', path], {
    stdio: 'ignore',
  });
  try {
    assert.doesNotThrow(() => assertOurs('pid', child.pid, { ...wt, path, pids: [child.pid] }));
  } finally {
    child.kill();
  }
});

test('allocateBlock starts at the range start', async () => {
  const repo = fakeRepo();
  const b = await allocateBlock(repo, 'agent-a', allFree);
  assert.deepEqual(b, {
    autologger_api: 20000,
    autologger_web: 20001,
    study_api: 20002,
    study_web: 20003,
    pg: 20004,
    s3: 20005,
  });
  assert.equal(mainSettings(repo).allocations['agent-a'], 20000);
});

test('skips a busy block', async () => {
  const repo = fakeRepo();
  const b = await allocateBlock(repo, 'agent-a', async (p) => p !== 20002);
  assert.equal(b.autologger_api, 20010);
});

test('skips a block whose pg or s3 port is busy', async () => {
  const pgBusy = await allocateBlock(fakeRepo(), 'agent-a', async (p) => p !== 20004);
  assert.equal(pgBusy.pg, 20014);
  const s3Busy = await allocateBlock(fakeRepo(), 'agent-a', async (p) => p !== 20005);
  assert.equal(s3Busy.s3, 20015);
});

test('concurrent allocations differ and settings still parse', async () => {
  const repo = fakeRepo();
  liveWorktree(repo, 'agent-a');
  liveWorktree(repo, 'agent-b');
  const [a, b] = await Promise.all([
    allocateBlock(repo, 'agent-a', allFree),
    allocateBlock(repo, 'agent-b', allFree),
  ]);
  assert.notEqual(a.autologger_api, b.autologger_api);
  const alloc = mainSettings(repo).allocations;
  assert.deepEqual(Object.keys(alloc).sort(), ['agent-a', 'agent-b']);
});

test('skips blocks of live worktrees and frees dead ones', async () => {
  const repo = fakeRepo();
  writeSettings(join(repo, '.claude', 'nrvo-dev.local.md'), {
    port_range: '20000-20999',
    allocations: { 'agent-live': 20000, 'agent-dead': 20010 },
  });
  liveWorktree(repo, 'agent-live');
  const b = await allocateBlock(repo, 'agent-new', allFree);
  assert.equal(b.autologger_api, 20010);
  assert.deepEqual(mainSettings(repo).allocations, { 'agent-live': 20000, 'agent-new': 20010 });
});

test('allocating again for the same worktree keeps its block', async () => {
  const repo = fakeRepo();
  await allocateBlock(repo, 'agent-a', allFree);
  const again = await allocateBlock(repo, 'agent-a', allFree);
  assert.equal(again.autologger_api, 20000);
});

test('fails when the range is exhausted', async () => {
  const repo = fakeRepo();
  await assert.rejects(
    allocateBlock(repo, 'agent-a', async () => false),
    /no free port block/,
  );
});

test('portIsFree', async () => {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  assert.equal(await portIsFree(port), false);
  await new Promise((r) => srv.close(r));
  assert.equal(await portIsFree(port), true);
});

test('assertOurs pid: path boundary and sane worktree path', () => {
  const base = mkdtempSync(join(tmpdir(), 'nrvo-bnd-'));
  const sib = join(base, 'agent-10');
  const mine = join(base, 'agent-1');
  mkdirSync(sib);
  mkdirSync(mine);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', sib], {
    stdio: 'ignore',
  });
  try {
    const wt = { name: 'agent-1', path: mine, pids: [child.pid] };
    assert.throws(() => assertOurs('pid', child.pid, wt), NotOursError);
    assert.doesNotThrow(() => assertOurs('pid', child.pid, { ...wt, name: 'agent-10', path: sib }));
    for (const path of ['/', 'relative/path/x', '/tmp', '']) {
      assert.throws(() => assertOurs('pid', child.pid, { ...wt, path }), NotOursError);
    }
  } finally {
    child.kill();
  }
});

test('port_range is validated and reserved ports are skipped', async () => {
  const cfg = (port_range) => {
    const repo = fakeRepo();
    writeSettings(join(repo, '.claude', 'nrvo-dev.local.md'), { port_range });
    return repo;
  };
  for (const bad of ['20999-20000', 'abc', '80-2000', '20000-70000', '20000'])
    await assert.rejects(allocateBlock(cfg(bad), 'agent-a', allFree), /port_range/, bad);
  // blocks 5170, 5180, 8790 and 18080 hold reserved ports (5173, 5183, 8790, 18081)
  const a = await allocateBlock(cfg('5170-5199'), 'agent-a', allFree);
  assert.equal(a.autologger_api, 5190);
  await assert.rejects(allocateBlock(cfg('8790-8799'), 'agent-a', allFree), /no free port block/);
  const c = await allocateBlock(cfg('18080-18099'), 'agent-a', allFree);
  assert.equal(c.autologger_api, 18090);
  // the user's Postgres and S3 ports too (54329, 54339, 9000, 9010)
  const e = await allocateBlock(cfg('54320-54349'), 'agent-a', allFree);
  assert.equal(e.autologger_api, 54340);
  const f = await allocateBlock(cfg('9000-9029'), 'agent-a', allFree);
  assert.equal(f.autologger_api, 9020);
});

test('liveness comes from the worktree list, wherever the worktree is', async () => {
  const repo = fakeRepo();
  const elsewhere = mkdtempSync(join(tmpdir(), 'nrvo-elsewhere-'));
  const live = join(elsewhere, 'agent-live');
  mkdirSync(live);
  writeSettings(join(repo, '.claude', 'nrvo-dev.local.md'), {
    allocations: { 'agent-live': 20000, 'agent-gone': 20010, 'agent-unlisted': 20020 },
  });
  liveWorktree(repo, 'agent-unlisted'); // dir exists but git does not list it: dead
  const b = await allocateBlock(repo, 'agent-new', allFree, () => [
    live,
    join(elsewhere, 'agent-gone'),
  ]);
  assert.equal(b.autologger_api, 20010);
  assert.deepEqual(mainSettings(repo).allocations, { 'agent-live': 20000, 'agent-new': 20010 });
});
