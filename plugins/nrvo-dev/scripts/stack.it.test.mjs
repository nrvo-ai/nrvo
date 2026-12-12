// Needs Docker and a few minutes; the user's own containers may be stopped or absent (they are
// only read, to check their state and start time are unchanged). Run with NRVO_STACK_IT=1;
// NRVO_IT_DATA_DIR reuses a fixture data folder (else a fresh one: the fixtures are built), and
// NRVO_IT_REF picks the fixture's git ref (default HEAD).
//
// Makes throw-away worktrees of this repo under .claude/worktrees/, brings their stacks up (each
// in its own compose project), checks them, takes them down and removes the worktrees.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMPOSE_FILE, psql } from './lib/containers.mjs';
import { userContainerStates } from './lib/docker-stub.mjs';
import { defaultRun, ensureNodeModules } from './lib/fixture.mjs';
import { isAlive } from './lib/processes.mjs';
import { freeBlock, projectName } from './lib/resources.mjs';
import { makeS3 } from './lib/s3.mjs';
import { repoRootOf } from './lib/settings.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const stack = join(here, 'stack.mjs');
const skip = !process.env.NRVO_STACK_IT;

const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const docker = (...args) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const listed = (...args) =>
  docker(...args)
    .split('\n')
    .filter(Boolean);
// our own project only: stop one of its services
const composeStop = (project, service) =>
  docker(
    'compose',
    '-p',
    project,
    '-f',
    COMPOSE_FILE,
    '--project-directory',
    dirname(COMPOSE_FILE),
    '--env-file',
    '/dev/null',
    'stop',
    service,
  );
const sql = (project, db, q) => psql(defaultRun, project, q, { db });
const s3Of = (s) => makeS3({ endpoint: s.s3.endpoint, key: s.s3.key, secret: s.s3.secret });

const top = skip ? null : git(here, 'rev-parse', '--show-toplevel');
const root = skip ? null : repoRootOf(top).root;
const dataDir = process.env.NRVO_IT_DATA_DIR || mkdtempSync(join(tmpdir(), 'nrvo-stack-it-'));
const ref = process.env.NRVO_IT_REF || 'HEAD';
const env = { ...process.env };
delete env.CLAUDE_PLUGIN_DATA;

function cli(wt, ...args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [stack, ...args], { cwd: wt, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

// A scratch worktree; removed (stack down first) after the test.
async function scratch(t) {
  const name = `agent-stackit-${randomBytes(4).toString('hex')}`;
  const wt = join(root, '.claude', 'worktrees', name);
  t.after(async () => {
    if (existsSync(wt)) {
      const r = await cli(wt, 'down');
      if (r.status !== 0) process.stderr.write(`cleanup down ${name}: ${r.stderr}\n`);
      git(top, 'worktree', 'remove', '--force', wt);
    }
    await freeBlock(root, name);
  });
  git(top, 'worktree', 'add', '--detach', wt, 'HEAD');
  await ensureNodeModules(root, wt);
  return { name, wt };
}

async function up(wt, apps) {
  const r = await cli(wt, 'up', '--apps', apps, '--data-dir', dataDir, '--ref', ref, '--json');
  assert.equal(r.status, 0, `stack up failed:\n${r.stderr}\n${r.stdout}`);
  return JSON.parse(r.stdout);
}

async function downAndCheck(wt, s) {
  const r = await cli(wt, 'down', '--json');
  assert.equal(r.status, 0, r.stderr);
  for (const pid of Object.values(s.pids)) assert.equal(isAlive(pid), false, `pid ${pid} running`);
  assert.deepEqual(listed('ps', '-aq', '--filter', `label=nrvo.dev.worktree=${s.worktree}`), []);
  assert.deepEqual(
    listed('volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${s.project}`),
    [],
  );
}

let userBefore;
let mainFile;
let hadMainFile;
let hadLockDir;
before(() => {
  if (skip) return;
  userBefore = userContainerStates();
  mainFile = join(root, '.claude', 'nrvo-dev.local.md');
  hadMainFile = existsSync(mainFile);
  hadLockDir = existsSync(join(root, '.claude', 'nrvo-dev')); // allocateBlock's lock folder
});
after(() => {
  if (skip) return;
  if (!hadMainFile) rmSync(mainFile, { force: true });
  if (!hadLockDir)
    try {
      rmdirSync(join(root, '.claude', 'nrvo-dev'));
    } catch {}
  assert.deepEqual(userContainerStates(), userBefore, "the user's containers are untouched");
});

test('up, migrate-forward, down', { skip, timeout: 20 * 60 * 1000 }, async (t) => {
  const { name, wt } = await scratch(t);
  const server = join(wt, 'apps', 'autologger', 'server');
  execFileSync('npx', ['drizzle-kit', 'generate', '--custom', '--name', 'stack_it'], {
    cwd: server,
    stdio: 'ignore',
  });
  const journal = JSON.parse(readFileSync(join(server, 'drizzle/meta/_journal.json'), 'utf8'));
  const added = journal.entries.at(-1);
  assert.match(added.tag, /stack_it$/);

  const s = await up(wt, 'autologger');
  const db = `wt_${name.replace(/-/g, '_')}_autologger`;
  assert.equal(s.databases.autologger, db);
  assert.equal(s.project, projectName(name, realpathSync(wt)));
  assert.equal(s.containers.postgres.state, 'running');
  // read-only look at our own container's labels
  assert.equal(
    docker('inspect', '-f', '{{index .Config.Labels "nrvo.dev.repo"}}', s.containers.postgres.name),
    root,
  );
  assert.deepEqual(
    await s3Of(s).list(s.buckets.autologger, '.nrvo-fixture-complete'),
    ['.nrvo-fixture-complete'],
    'the bucket is marked complete',
  );
  assert.ok(s.test_database_url?.includes(`:${s.postgres.port}/`));
  assert.ok(existsSync(s.fixture.autologger.answers));

  const res = await fetch(`${s.urls.autologger.api}/api/capabilities`);
  assert.equal(res.status, 200);
  await res.body?.cancel();
  const web = await fetch(`${s.urls.autologger.web}/`);
  assert.equal(web.status, 200);
  await web.body?.cancel();
  const last = await sql(s.project, db, 'select max(created_at) from drizzle.__drizzle_migrations');
  assert.equal(Number(last), added.when, 'the worktree-only migration was applied');

  await downAndCheck(wt, s);
});

test('two stacks at once are isolated; up repairs stopped containers and keeps data; down removes all', {
  skip,
  timeout: 20 * 60 * 1000,
}, async (t) => {
  const [a, b] = await Promise.all([scratch(t), scratch(t)]);
  const [sa, sb] = await Promise.all([up(a.wt, 'study'), up(b.wt, 'study')]);
  assert.notEqual(sa.project, sb.project);
  assert.notEqual(sa.postgres.port, sb.postgres.port);
  assert.ok(sa.test_database_url && sb.test_database_url);
  const dbA = sa.databases.study;
  const dbB = sb.databases.study;
  const bucketA = sa.buckets.study;
  const bucketB = sb.buckets.study;

  // A's own data is invisible from B
  await sql(sa.project, dbA, 'create table it_probe (x int); insert into it_probe values (42)');
  await s3Of(sa).put(bucketA, 'it/probe.txt', Buffer.from('a'));
  assert.equal(await sql(sb.project, dbB, "select to_regclass('it_probe') is null"), 't');
  assert.deepEqual(await s3Of(sb).list(bucketB, 'it/'), []);
  assert.equal(await s3Of(sb).exists(bucketA), false, "B's S3 has no bucket of A");
  const sessionsA = await sql(sa.project, dbA, 'select count(*) from pg_tables');
  assert.ok(Number(sessionsA) > 1, 'the fixture was restored');

  // repair: a stopped s3 is started again, the data stays
  composeStop(sa.project, 's3');
  const r1 = await up(a.wt, 'study');
  assert.equal(r1.containers.s3.state, 'running');
  assert.equal(await sql(sa.project, dbA, 'select x from it_probe'), '42');
  assert.equal((await s3Of(r1).get(bucketA, 'it/probe.txt')).toString(), 'a');
  // a stopped postgres too
  composeStop(sa.project, 'postgres');
  const r2 = await up(a.wt, 'study');
  assert.equal(r2.containers.postgres.state, 'running');
  assert.equal(await sql(sa.project, dbA, 'select x from it_probe'), '42', 'the table survives');
  const api = await fetch(`${r2.urls.study.api}/api/capabilities`);
  assert.equal(api.status, 200);
  await api.body?.cancel();

  await downAndCheck(a.wt, r2);
  // B is untouched by A's down
  assert.equal(
    listed('ps', '--filter', `label=nrvo.dev.worktree=${b.name}`, '--format', '{{.State}}').join(),
    'running,running',
  );
  await downAndCheck(b.wt, sb);
});
