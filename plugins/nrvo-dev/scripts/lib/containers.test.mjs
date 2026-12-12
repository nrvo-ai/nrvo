import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  COMPOSE_FILE,
  composeDown,
  composeEnv,
  composePort,
  composeUp,
  dockerReady,
  ensureImage,
  fixtureVars,
  labelledProjects,
  PG_IMAGE,
  pgExec,
  projectContainers,
  stackVars,
  waitForS3,
} from './containers.mjs';
import { assertNoUserContainers, fakeDocker, fakeS3, stackContainer } from './docker-stub.mjs';

test('compose commands name our project and the plugin compose file, never a repo .env', async () => {
  const { run, calls } = fakeDocker();
  await composeUp(
    run,
    'nrvo-wt-agent-x',
    stackVars({ name: 'agent-x', path: '/w/agent-x', repo: '/w', pg: 20004, s3: 20005 }),
    { env: { PATH: '/bin', COMPOSE_FILE: 'user.yaml', COMPOSE_PROJECT_NAME: 'autologger' } },
  );
  const [c] = calls;
  assert.equal(c.cmd, 'docker');
  assert.deepEqual(c.args.slice(0, 9), [
    'compose',
    '-p',
    'nrvo-wt-agent-x',
    '-f',
    COMPOSE_FILE,
    '--project-directory',
    join(COMPOSE_FILE, '..'),
    '--env-file',
    '/dev/null',
  ]);
  assert.deepEqual(c.args.slice(9, 12), ['up', '-d', '--wait']);
  assert.equal(c.opts.env.COMPOSE_FILE, undefined, 'user compose variables are dropped');
  assert.equal(c.opts.env.COMPOSE_PROJECT_NAME, undefined);
  assert.equal(c.opts.env.PATH, '/bin');
  assert.equal(c.opts.env.NRVO_OWNER_LABEL, 'nrvo.dev.worktree=agent-x');
  assert.equal(c.opts.env.NRVO_DETAIL_LABEL, 'nrvo.dev.path=/w/agent-x');
  assert.equal(c.opts.env.NRVO_REPO_LABEL, 'nrvo.dev.repo=/w');
  assert.equal(c.opts.env.NRVO_PG_PORT, '20004');
  assert.equal(c.opts.env.NRVO_S3_PORT, '20005');
  assertNoUserContainers(calls);
});

test('assertNoUserContainers wants the plugin compose file and --env-file /dev/null on every compose call', () => {
  const call = (...args) => [{ cmd: 'docker', args: ['compose', '-p', 'nrvo-wt-a', ...args] }];
  const full = ['-f', COMPOSE_FILE, '--env-file', '/dev/null', 'ps'];
  assert.doesNotThrow(() => assertNoUserContainers(call(...full)));
  assert.throws(() => assertNoUserContainers(call('--env-file', '/dev/null', 'ps')), /-f/);
  assert.throws(
    () => assertNoUserContainers(call('-f', '/repo/compose.yaml', '--env-file', '/dev/null', 'ps')),
    /-f/,
  );
  assert.throws(() => assertNoUserContainers(call('-f', COMPOSE_FILE, 'ps')), /env-file/);
  assert.throws(
    () => assertNoUserContainers(call('-f', COMPOSE_FILE, '--env-file', '.env', 'ps')),
    /env-file/,
  );
});

test('dockerReady runs one docker info and names the first line of the error', async () => {
  const ok = fakeDocker();
  await dockerReady(ok.run);
  assert.deepEqual(
    ok.calls.map((c) => c.args[0]),
    ['info'],
  );
  const down = fakeDocker({
    fail: () => new Error('Cannot connect to the Docker daemon\nmore detail'),
  });
  await assert.rejects(dockerReady(down.run), (e) => {
    assert.equal(e.message, 'Docker is not running: Cannot connect to the Docker daemon');
    assert.equal(e.dockerDown, true);
    return true;
  });
});

test('every function refuses a project that is not ours', async () => {
  const { run, calls } = fakeDocker();
  for (const p of ['autologger', 'study', 'nrvo-fixture-build-other', 'nrvo-wt-', '-p'])
    await assert.rejects(() => composeDown(run, p), /refusing/, p);
  await assert.rejects(() => pgExec(run, 'study', ['psql']), /refusing/);
  await assert.rejects(() => projectContainers(run, 'autologger'), /refusing/);
  assert.equal(calls.length, 0);
});

test('pgExec runs inside the project through compose exec, never docker exec', async () => {
  const { run, calls } = fakeDocker();
  await pgExec(run, 'nrvo-fixture-build-study', ['createdb', '-U', 'nrvo', 'x']);
  assert.deepEqual(calls[0].args.slice(9), [
    'exec',
    '-T',
    'postgres',
    'createdb',
    '-U',
    'nrvo',
    'x',
  ]);
  assertNoUserContainers(calls);
});

test('down removes volumes unless asked to keep them', async () => {
  const { run, calls } = fakeDocker();
  await composeDown(run, 'nrvo-wt-a');
  await composeDown(run, 'nrvo-wt-a', { volumes: false });
  assert.ok(calls[0].args.includes('-v'));
  assert.ok(!calls[1].args.includes('-v'));
  assert.ok(calls.every((c) => c.args.includes('--remove-orphans')));
});

test('fixture builds publish ephemeral ports with fixture-build labels', async () => {
  const { run, calls } = fakeDocker();
  await composeUp(
    run,
    'nrvo-fixture-build-autologger',
    fixtureVars({ app: 'autologger', pid: 42 }),
  );
  const env = calls[0].opts.env;
  assert.equal(env.NRVO_PG_PORT, '');
  assert.equal(env.NRVO_OWNER_LABEL, 'nrvo.dev.fixture-build=autologger');
  assert.equal(env.NRVO_DETAIL_LABEL, 'nrvo.dev.pid=42');
  assert.equal(await composePort(run, 'nrvo-fixture-build-autologger', 'postgres', 5432), 32768);
});

test('ensureImage builds from the main checkout only when the image is missing', async () => {
  const main = mkdtempSync(join(tmpdir(), 'nrvo-img-'));
  mkdirSync(join(main, 'deploy', 'postgres'), { recursive: true });
  writeFileSync(join(main, 'deploy', 'postgres', 'Dockerfile'), 'FROM postgres:17-alpine\n');
  const present = fakeDocker();
  assert.equal(await ensureImage(present.run, { mainRoot: main }), false);
  assert.equal(present.calls.length, 1);
  const missing = fakeDocker({ fail: (_c, a) => a[0] === 'image' && new Error('no such image') });
  assert.equal(await ensureImage(missing.run, { mainRoot: main }), true);
  assert.deepEqual(missing.calls[1].args, [
    'build',
    '-t',
    PG_IMAGE,
    join(main, 'deploy', 'postgres'),
  ]);
  await assert.rejects(
    ensureImage(missing.run, { mainRoot: join(main, 'nope') }),
    /Dockerfile is not there/,
  );
});

test('labelledProjects groups our containers and volumes by project', async () => {
  const { run } = fakeDocker({
    containers: [
      stackContainer('nrvo-wt-a', 'postgres', { worktree: 'a', path: '/w/a' }),
      stackContainer('nrvo-wt-a', 's3', { worktree: 'a', path: '/w/a', state: 'exited' }),
      {
        id: 'u',
        name: 'study-postgres-1',
        state: 'running',
        service: 'postgres',
        project: 'study',
      },
    ],
    volumes: [
      {
        name: 'nrvo-fixture-build-study_pgdata',
        project: 'nrvo-fixture-build-study',
        role: 'fixture-build',
        fixture_build: 'study',
        pid: '7',
      },
    ],
  });
  const projects = await labelledProjects(run);
  assert.deepEqual(
    projects.map((p) => [p.project, p.containers.map((c) => c.state), p.volumes.length]),
    [
      ['nrvo-wt-a', ['running', 'exited'], 0],
      ['nrvo-fixture-build-study', [], 1],
    ],
  );
  assert.equal(projects[0].worktree, 'a');
  assert.equal(projects[1].pid, 7);
});

test('composeEnv keeps the caller environment but none of its COMPOSE_ or NRVO_ variables', () => {
  const env = composeEnv(
    { NRVO_ROLE: 'stack' },
    { HOME: '/h', COMPOSE_FILE: 'x', NRVO_PG_PORT: '1' },
  );
  assert.deepEqual(env, { HOME: '/h', NRVO_ROLE: 'stack' });
});

test('waitForS3 waits until an object can be written and read back', async () => {
  const s3 = fakeS3();
  let fails = 2;
  const get = s3.get;
  s3.get = async (b, k) => {
    if (fails-- > 0) throw new Error('HTTP 500');
    return get(b, k);
  };
  await waitForS3(s3, { pollMs: 1 });
  assert.equal(fails, -1, 'retried until the read worked');
  assert.ok(s3.store.has('nrvo-ready'));
  const never = { ...fakeS3(), reachable: async () => false };
  await assert.rejects(waitForS3(never, { timeoutMs: 20, pollMs: 5 }), /not ready within/);
});
