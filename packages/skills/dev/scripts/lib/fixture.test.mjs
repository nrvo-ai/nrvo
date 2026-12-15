import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertNoUserContainers, fakeDocker, fakeS3 } from './docker-stub.mjs';
import { defaultRun, ensureFixture, fixtureKey, withLock } from './fixture.mjs';
import { signRequest } from './s3.mjs';
import { writeSettings } from './settings.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });

function tempRepo() {
  const root = mkdtempSync(join(tmpdir(), 'nrvo-fixture-'));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 't@example.com');
  git(root, 'config', 'user.name', 't');
  const put = (rel, text) => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  put('apps/autologger/server/scripts/fixture.ts', 'seed v1');
  put('apps/autologger/server/drizzle/0000_init.sql', 'create table a();');
  put('apps/study/server/drizzle/0000_init.sql', 'create table s();');
  put('packages/documents/drizzle/0000_docs.sql', 'create table d();');
  put('README.md', 'x');
  put('package-lock.json', '{}');
  const commit = (msg) => {
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', msg);
  };
  commit('one');
  return { root, put, commit };
}

test('key changes when a migration is added', () => {
  const { root, put, commit } = tempRepo();
  const before = fixtureKey(root, 'autologger', 'HEAD');
  assert.match(before, /^[0-9a-f]{16}$/);
  put('apps/autologger/server/drizzle/0001_more.sql', 'alter table a();');
  commit('migration');
  assert.notEqual(fixtureKey(root, 'autologger', 'HEAD'), before);
});

test('key ignores unrelated files and the other app', () => {
  const { root, put, commit } = tempRepo();
  const before = fixtureKey(root, 'autologger', 'HEAD');
  put('README.md', 'changed');
  put('apps/study/server/drizzle/0001_x.sql', 'x');
  commit('unrelated');
  assert.equal(fixtureKey(root, 'autologger', 'HEAD'), before);
});

test('study key follows the documents package migrations', () => {
  const { root, put, commit } = tempRepo();
  const before = fixtureKey(root, 'study', 'HEAD');
  put('packages/documents/drizzle/0001_x.sql', 'x');
  commit('docs migration');
  assert.notEqual(fixtureKey(root, 'study', 'HEAD'), before);
});

// A cached fixture: done, dump and meta (storage as given).
function cached(root, dataDir, { storage = true } = {}) {
  const key = fixtureKey(root, 'autologger', 'HEAD');
  const dir = join(dataDir, 'fixture', 'autologger', key);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'done'), '');
  writeFileSync(join(dir, 'dump.pgc'), 'x');
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ key, storage }));
  return { key, dir };
}

const seedCall = (calls) =>
  calls.find((c) => c.cmd === 'npm' && c.args[0] === 'run' && !c.args.includes('--answers'));
const allCalls = [];

test('ensureFixture skips the build when the cache is complete, without Docker', async () => {
  const { root } = tempRepo();
  const dataDir = mkdtempSync(join(tmpdir(), 'nrvo-data-'));
  const { key, dir } = cached(root, dataDir);
  const { run, calls } = fakeDocker();
  const out = await ensureFixture(root, 'autologger', { dataDir, ref: 'HEAD', run });
  assert.deepEqual(out, { key, dir });
  assert.equal(calls.length, 0);
});

test('a cache built without storage is rebuilt once', async () => {
  const { root } = tempRepo();
  const dataDir = mkdtempSync(join(tmpdir(), 'nrvo-data-'));
  const { dir } = cached(root, dataDir, { storage: false });
  const { run, calls } = fakeDocker();
  allCalls.push(calls);
  await ensureFixture(root, 'autologger', { dataDir, ref: 'HEAD', run, s3For: () => fakeS3() });
  assert.ok(seedCall(calls), 'rebuilt');
  assert.equal(JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')).storage, true);
  const again = fakeDocker();
  await ensureFixture(root, 'autologger', { dataDir, ref: 'HEAD', run: again.run });
  assert.equal(again.calls.length, 0, 'once');
});

test('the build runs in its own compose project and removes it', async () => {
  const { root } = tempRepo();
  const dataDir = mkdtempSync(join(tmpdir(), 'nrvo-data-'));
  const key = fixtureKey(root, 'autologger', 'HEAD');
  const docker = fakeDocker();
  allCalls.push(docker.calls);
  const s3 = fakeS3({ buckets: { [`nrvo-fixture-${key}`]: { 'shows/a.txt': Buffer.from('hi') } } });
  const endpoints = [];
  const out = await ensureFixture(root, 'autologger', {
    dataDir,
    ref: 'HEAD',
    run: docker.run,
    s3For: (e) => {
      endpoints.push(e);
      return s3;
    },
  });
  const compose = docker.calls.filter((c) => c.cmd === 'docker' && c.args[0] === 'compose');
  assert.ok(compose.every((c) => c.args[2] === 'nrvo-fixture-build-autologger'));
  const subs = compose.map((c) => c.args[c.args.indexOf('/dev/null') + 1]);
  assert.equal(subs[0], 'down', 'a dead build left behind is removed first');
  assert.equal(subs[1], 'up');
  assert.equal(subs.at(-1), 'down', 'the build project is removed at the end');
  assert.ok(compose.at(-1).args.includes('-v'), 'with its volumes');
  assert.equal(docker.state.containers.length, 0);
  const env = docker.compose('up')[0].opts.env;
  assert.equal(env.NRVO_OWNER_LABEL, 'nrvo.dev.fixture-build=autologger');
  assert.equal(env.NRVO_DETAIL_LABEL, `nrvo.dev.pid=${process.pid}`);
  assert.equal(env.NRVO_PG_PORT, '', 'ephemeral ports');
  assert.deepEqual(endpoints, ['http://127.0.0.1:32769']);
  // the only database it creates is the build's own; no template database any more
  const created = docker.exec('createdb').map((c) => c.args.at(-1));
  assert.deepEqual(created, [`nrvo_fixture_build_${key}`]);
  assert.equal(
    docker.calls.filter((c) => c.args.some((a) => a === `nrvo_fixture_${key}`)).length,
    0,
  );
  assert.deepEqual(s3.ops.filter((o) => o[1] !== 'nrvo-ready')[0], [
    'create',
    `nrvo-fixture-${key}`,
  ]);
  const seed = seedCall(docker.calls);
  assert.deepEqual(seed.args.slice(0, 4), ['run', '-s', 'fixture', '-w']);
  assert.equal(
    seed.opts.env.DATABASE_URL,
    `postgres://nrvo:nrvo@127.0.0.1:32768/nrvo_fixture_build_${key}`,
  );
  assert.equal(seed.opts.env.S3_ENDPOINT, 'http://127.0.0.1:32769');
  assert.equal(seed.opts.env.S3_BUCKET, `nrvo-fixture-${key}`);
  assert.equal(seed.opts.env.S3_ACCESS_KEY_ID, 'nrvo');
  const dump = docker.exec('pg_dump')[0];
  assert.equal(dump.opts.stdoutFile, join(out.dir, 'dump.pgc'));
  assert.equal(readFileSync(join(out.dir, 'objects', 'shows', 'a.txt'), 'utf8'), 'hi');
  const meta = JSON.parse(readFileSync(join(out.dir, 'meta.json'), 'utf8'));
  assert.deepEqual([meta.app, meta.key, meta.storage], ['autologger', out.key, true]);
  assert.ok(existsSync(join(out.dir, 'done')));
  assert.ok(existsSync(join(out.dir, 'answers.json')));
  // the build worktree is added, then removed and pruned once the build succeeded
  const wtCalls = docker.calls.filter((c) => c.cmd === 'git' && c.args.includes('worktree'));
  const verbs = wtCalls.map((c) => c.args[c.args.indexOf('worktree') + 1]);
  assert.deepEqual(verbs, ['prune', 'add', 'remove', 'prune']);
  assert.ok(wtCalls[2].args.includes('--force'));
});

test('a build checks Docker first: with Docker down it fails before any git or docker work', async () => {
  const { root } = tempRepo();
  const dataDir = mkdtempSync(join(tmpdir(), 'nrvo-data-'));
  const docker = fakeDocker({
    fail: (cmd) => cmd === 'docker' && new Error('Cannot connect to the Docker daemon\nat unix'),
  });
  allCalls.push(docker.calls);
  await assert.rejects(
    ensureFixture(root, 'study', { dataDir, ref: 'HEAD', run: docker.run, s3For: () => fakeS3() }),
    /^Error: Docker is not running: Cannot connect to the Docker daemon$/,
  );
  assert.deepEqual(
    docker.calls.map((c) => `${c.cmd} ${c.args[0]}`),
    ['docker info'],
  );
});

test('a failing seed still removes the build project and leaves no done', async () => {
  const { root } = tempRepo();
  const dataDir = mkdtempSync(join(tmpdir(), 'nrvo-data-'));
  const docker = fakeDocker({
    fail: (cmd, args) => cmd === 'npm' && args[0] === 'run' && new Error('seed boom'),
  });
  allCalls.push(docker.calls);
  await assert.rejects(
    ensureFixture(root, 'study', { dataDir, ref: 'HEAD', run: docker.run, s3For: () => fakeS3() }),
    /seed boom/,
  );
  const last = docker.calls.filter((c) => c.cmd === 'docker').at(-1);
  assert.equal(last.args[last.args.indexOf('/dev/null') + 1], 'down');
  assert.equal(last.args[2], 'nrvo-fixture-build-study');
  assert.equal(docker.state.containers.length, 0);
  const key = fixtureKey(root, 'study', 'HEAD');
  assert.equal(existsSync(join(dataDir, 'fixture', 'study', key, 'done')), false);
  assert.equal(existsSync(join(dataDir, 'fixture', 'study', '.lock')), false, 'lock released');
});

test('a build project of a live builder is left alone', async () => {
  const { root } = tempRepo();
  const dataDir = mkdtempSync(join(tmpdir(), 'nrvo-data-'));
  const busy = {
    id: 'b',
    name: 'nrvo-fixture-build-autologger-postgres-1',
    state: 'running',
    service: 'postgres',
    project: 'nrvo-fixture-build-autologger',
    role: 'fixture-build',
    fixture_build: 'autologger',
    pid: String(process.ppid),
  };
  const docker = fakeDocker({ containers: [busy] });
  await assert.rejects(
    ensureFixture(root, 'autologger', { dataDir, ref: 'HEAD', run: docker.run }),
    /another fixture build/,
  );
  assert.equal(docker.compose('down').length, 0);
});

test('signRequest produces an AWS4 authorization with signed host and date', () => {
  const h = signRequest({
    method: 'GET',
    url: new URL('http://localhost:9000/bucket?list-type=2'),
    key: 'AKID',
    secret: 'SECRET',
    region: 'us-east-1',
    body: Buffer.alloc(0),
    now: new Date('2026-01-02T03:04:05Z'),
  });
  assert.equal(h['x-amz-date'], '20260102T030405Z');
  assert.match(
    h.authorization,
    /^AWS4-HMAC-SHA256 Credential=AKID\/20260102\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
  );
});

test('two concurrent calls build once', async () => {
  const { root } = tempRepo();
  const dataDir = mkdtempSync(join(tmpdir(), 'nrvo-data-'));
  const docker = fakeDocker();
  const run = async (cmd, args, opts) => {
    await new Promise((r) => setTimeout(r, 5));
    return docker.run(cmd, args, opts);
  };
  const opts = { dataDir, ref: 'HEAD', run, s3For: () => fakeS3() };
  const [a, b] = await Promise.all([
    ensureFixture(root, 'autologger', opts),
    ensureFixture(root, 'autologger', opts),
  ]);
  assert.deepEqual(a, b);
  assert.equal(
    docker.calls.filter(
      (c) => c.cmd === 'npm' && c.args[0] === 'run' && !c.args.includes('--answers'),
    ).length,
    1,
  );
});

test('a dead owner leaves a stale lock that is taken over', async () => {
  const { root } = tempRepo();
  const dataDir = mkdtempSync(join(tmpdir(), 'nrvo-data-'));
  cached(root, dataDir);
  mkdirSync(join(dataDir, 'fixture', 'autologger', '.lock'), { recursive: true });
  writeFileSync(join(dataDir, 'fixture', 'autologger', '.lock', 'owner'), '2147483646:abc');
  await ensureFixture(root, 'autologger', { dataDir, ref: 'HEAD', run: fakeDocker().run });
});

test('refs starting with a dash are refused', () => {
  const { root } = tempRepo();
  assert.throws(() => fixtureKey(root, 'autologger', '--output=x'), /bad git ref/);
});

test('defaultRun rejects when the reader fails without consuming stdin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nrvo-run-'));
  const big = join(dir, 'big');
  writeFileSync(big, Buffer.alloc(8 * 1024 * 1024));
  await assert.rejects(defaultRun('false', [], { stdinFile: big }));
});

test('two waiters on a dead-pid lock never hold it together', async () => {
  const lock = join(mkdtempSync(join(tmpdir(), 'nrvo-lock-')), '.lock');
  mkdirSync(lock);
  writeFileSync(join(lock, 'owner'), '999999:dead');
  let holders = 0;
  let maxHolders = 0;
  let runs = 0;
  const opts = { pollMs: 1, isAlive: (pid) => pid !== 999999 };
  const job = () =>
    withLock(
      lock,
      async () => {
        runs++;
        holders++;
        maxHolders = Math.max(maxHolders, holders);
        await new Promise((r) => setTimeout(r, 20));
        holders--;
      },
      opts,
    );
  await Promise.all([job(), job(), job()]);
  assert.equal(runs, 3);
  assert.equal(maxHolders, 1);
  assert.equal(existsSync(lock), false);
});

const tempLock = () => join(mkdtempSync(join(tmpdir(), 'nrvo-lock-')), '.lock');

test('a takeover that finds a new live owner does not remove it', async () => {
  const lock = tempLock();
  mkdirSync(lock);
  writeFileSync(join(lock, 'owner'), '999999:dead');
  let ran = false;
  let sawLive = false;
  await withLock(
    lock,
    async () => {
      ran = true;
    },
    {
      pollMs: 1,
      isAlive: (pid) => pid !== 999999,
      onTakeover: () => {
        if (sawLive) return;
        sawLive = true;
        // another process replaced the dead lock between our read and our takeover
        rmSync(lock, { recursive: true });
        mkdirSync(lock);
        writeFileSync(join(lock, 'owner'), `${process.pid}:other`);
        setTimeout(() => rmSync(lock, { recursive: true, force: true }), 30);
      },
    },
  );
  assert.ok(sawLive && ran);
});

test('release leaves a lock that is no longer ours', async () => {
  const lock = tempLock();
  await withLock(lock, async () => {
    rmSync(lock, { recursive: true });
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner'), '1:someoneelse');
  });
  assert.equal(readFileSync(join(lock, 'owner'), 'utf8'), '1:someoneelse');
});

test('a takeover dir older than 10 s is cleared', async () => {
  const lock = tempLock();
  mkdirSync(lock);
  writeFileSync(join(lock, 'owner'), '999999:dead');
  mkdirSync(`${lock}.takeover`);
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${lock}.takeover`, old, old);
  await withLock(lock, async () => {}, { pollMs: 1, isAlive: (pid) => pid !== 999999 });
  assert.equal(existsSync(`${lock}.takeover`), false);
  assert.equal(existsSync(lock), false);
});

test('ensureFixture from a worktree uses the main settings and leaves the worktree settings alone', async () => {
  const { root } = tempRepo();
  const wt = join(root, '.claude', 'worktrees', 'agent-f1');
  git(root, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
  writeSettings(join(root, '.claude', 'nrvo-dev.local.md'), {
    fixture_ref: 'HEAD', // the default origin/main does not exist here: only main's value works
    // an old settings block naming the user's containers is ignored
    apps: { autologger: { postgres: 'autologger-postgres-1', pg_port: 54329 } },
  });
  const dataDir = mkdtempSync(join(tmpdir(), 'nrvo-data-'));
  const docker = fakeDocker();
  allCalls.push(docker.calls);
  const out = await ensureFixture(wt, 'autologger', {
    dataDir,
    run: docker.run,
    s3For: () => fakeS3(),
  });
  assert.equal(out.key, fixtureKey(root, 'autologger', 'HEAD'));
  assert.ok(docker.compose('up').length === 1);
  assert.equal(existsSync(join(wt, '.claude', 'nrvo-dev.local.md')), false);
});

test('no fixture command names a user container or port, or runs docker exec', () => {
  assert.ok(allCalls.length >= 4);
  for (const calls of allCalls) assertNoUserContainers(calls);
});
