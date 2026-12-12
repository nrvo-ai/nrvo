import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { COMPOSE_FILE } from './lib/containers.mjs';
import { assertNoUserContainers, fakeDocker, fakeS3, stackContainer } from './lib/docker-stub.mjs';
import { isAlive, killTree } from './lib/processes.mjs';
import { portsOf, projectName } from './lib/resources.mjs';
import { readSettings, worktreeSettingsPath, writeSettings } from './lib/settings.mjs';
import { main } from './stack.mjs';

const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// A temp repo with one worktree at .claude/worktrees/<name>.
function tempRepo(name = 'agent-t1') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nrvo-stack-')));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 't@example.com');
  git(root, 'config', 'user.name', 't');
  writeFileSync(join(root, '.gitignore'), '.claude/nrvo-dev.local.md\n.claude/nrvo-dev/\n'); // as the repo's
  git(root, 'add', '.gitignore');
  git(root, 'commit', '-q', '-m', 'one');
  // the worktree's branch is "on origin/main" when origin/main is this commit
  git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const wt = join(root, '.claude', 'worktrees', name);
  mkdirSync(join(root, '.claude', 'worktrees'), { recursive: true });
  git(root, 'worktree', 'add', '-q', '-b', `b-${name}`, wt);
  return { root, wt };
}

// Marks a worktree finished (status done) with a settings file older than the 10 minute idle limit.
function finishedLongAgo(wt) {
  writeSettings(worktreeSettingsPath(wt), { feature: 'f', status: 'done' });
  const old = new Date(Date.now() - 30 * 60_000);
  utimesSync(worktreeSettingsPath(wt), old, old);
}

// the compose project of the worktree `name` at `wt`
const P = (wt, name = basename(wt)) => projectName(name, wt);

const allCalls = []; // every test's docker stub calls, checked by the last test

// Records every external call; Docker and S3 are fakes (lib/docker-stub.mjs), nothing touches
// them for real.
function stubs(over = {}, dockerState = {}) {
  const docker = fakeDocker(dockerState);
  allCalls.push(docker.calls);
  const s3 = fakeS3();
  const calls = docker.calls;
  const out = [];
  const err = [];
  const deps = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    run: docker.run,
    ensureFixture: async () => assert.fail('no fixture expected'),
    allocateBlock: async () => assert.fail('no allocation expected'),
    ensureNodeModules: async () => {},
    spawnDetached: () => assert.fail('no spawn expected'),
    s3For: () => s3,
    health: async () => true,
    killTree: async (pid) => {
      calls.push({ cmd: 'kill', args: [pid] });
      await killTree(pid);
    },
    ...over,
  };
  return { deps, calls, out, err, docker, s3 };
}

// Commands that change something: anything but docker ps / volume ls / image inspect reads.
const changes = (calls) =>
  calls.filter((c) => !(c.cmd === 'docker' && ['ps', 'volume', 'image'].includes(c.args[0])));

// A real detached process whose command line names `path` (as the stack's node processes do).
function sleeper(path) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', path], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  return child.pid;
}

test('up refuses in the main checkout', async () => {
  const { root } = tempRepo();
  const { deps, calls } = stubs({ cwd: root });
  const code = await main(['up', '--data-dir', join(root, 'data')], deps);
  assert.equal(code, 4);
  assert.equal(calls.length, 0);
});

test('up needs --data-dir', async () => {
  const { wt } = tempRepo();
  const { deps } = stubs({ cwd: wt });
  assert.equal(await main(['up'], deps), 2);
});

test("down refuses a project that is not the worktree's", async () => {
  const { wt } = tempRepo();
  writeSettings(worktreeSettingsPath(wt), {
    stack: 'up',
    apps: ['autologger'],
    project: 'autologger',
    pids: {},
  });
  const { deps, calls } = stubs({ cwd: wt });
  const code = await main(['down'], deps);
  assert.equal(code, 3);
  assert.equal(calls.length, 0);
  assert.equal(readSettings(worktreeSettingsPath(wt)).data.stack, 'up');
});

test('down refuses (exit 3, nothing run) when a project container is labelled for another worktree', async () => {
  const { root, wt } = tempRepo();
  const live = sleeper(wt);
  try {
    writeSettings(worktreeSettingsPath(wt), {
      stack: 'up',
      apps: ['study'],
      project: P(wt),
      pids: { 'study-server': live },
    });
    const { deps, calls } = stubs(
      { cwd: wt },
      {
        containers: [
          stackContainer(P(wt), 'postgres', { worktree: 'agent-t1', path: wt, repo: root }),
          stackContainer(P(wt), 's3', {
            worktree: 'agent-t1',
            repo: root,
            path: join(root, 'elsewhere'),
          }),
        ],
      },
    );
    assert.equal(await main(['down'], deps), 3);
    assert.deepEqual(changes(calls), []);
    assert.ok(isAlive(live), 'nothing killed');
  } finally {
    await killTree(live);
  }
});

test('down refuses a recorded pid that does not run in the worktree', async () => {
  const { wt } = tempRepo();
  const stranger = sleeper('/somewhere/else');
  try {
    writeSettings(worktreeSettingsPath(wt), {
      stack: 'up',
      apps: ['autologger'],
      project: P(wt),
      pids: { 'autologger-server': stranger },
    });
    const { deps, calls } = stubs({ cwd: wt });
    assert.equal(await main(['down'], deps), 3);
    assert.deepEqual(changes(calls), []);
    assert.ok(isAlive(stranger));
  } finally {
    await killTree(stranger);
  }
});

test('down only kills recorded pids and removes the project with its volumes', async () => {
  const { root, wt } = tempRepo();
  const recorded = sleeper(wt);
  const other = sleeper(wt); // also inside the worktree, but not recorded
  try {
    writeSettings(join(root, '.claude', 'nrvo-dev.local.md'), {
      port_range: '20000-20999',
      allocations: { 'agent-t1': 20000, 'agent-x': 20010 },
    });
    writeSettings(
      worktreeSettingsPath(wt),
      {
        feature: 'f',
        status: 'working',
        stack: 'up',
        apps: ['autologger'],
        project: P(wt),
        pids: { 'autologger-server': recorded },
      },
      '# Brief\n',
    );
    const { deps, calls, docker } = stubs(
      { cwd: wt },
      {
        containers: ['postgres', 's3'].map((svc) =>
          stackContainer(P(wt), svc, { worktree: 'agent-t1', path: wt, repo: root }),
        ),
        volumes: [
          {
            name: `${P(wt)}_pgdata`,
            project: P(wt),
            role: 'stack',
            worktree: 'agent-t1',
            path: wt,
            repo: root,
          },
        ],
      },
    );
    assert.equal(await main(['down'], deps), 0);
    assert.deepEqual(
      calls.filter((c) => c.cmd === 'kill').map((c) => c.args[0]),
      [recorded],
    );
    assert.equal(isAlive(recorded), false);
    assert.ok(isAlive(other));
    const [downCall] = docker.compose('down');
    assert.equal(downCall.args[2], P(wt));
    assert.ok(downCall.args.includes('-v'));
    assert.equal(docker.state.containers.length, 0);
    assert.equal(docker.state.volumes.length, 0);
    const s = readSettings(worktreeSettingsPath(wt));
    assert.equal(s.data.stack, 'down');
    assert.equal(s.data.status, 'working', 'other fields kept');
    assert.equal(s.body.trim(), '# Brief');
    const main_ = readSettings(join(root, '.claude', 'nrvo-dev.local.md')).data;
    assert.deepEqual(main_.allocations, { 'agent-x': 20010 });
  } finally {
    await killTree(recorded);
    await killTree(other);
  }
});

test('down on a stack of the previous version warns, kills its processes, frees the block and changes nothing in docker', async () => {
  const { root, wt } = tempRepo();
  const recorded = sleeper(wt);
  try {
    writeSettings(join(root, '.claude', 'nrvo-dev.local.md'), {
      allocations: { 'agent-t1': 20000 },
    });
    writeSettings(worktreeSettingsPath(wt), {
      stack: 'up',
      apps: ['autologger'],
      db: 'wt_agent_t1',
      bucket: 'wt-agent-t1',
      pids: { autologger_server: recorded },
    });
    const { deps, calls, err } = stubs({ cwd: wt });
    assert.equal(await main(['down', '--json'], deps), 0);
    assert.match(
      err.join(''),
      /previous nrvo-dev version.*nothing in the user's containers was touched/,
    );
    // only reads: it looks for the worktree's own project, finds none and removes nothing
    assert.equal(changes(calls).filter((c) => c.cmd === 'docker').length, 0);
    assert.equal(isAlive(recorded), false);
    assert.deepEqual(
      readSettings(join(root, '.claude', 'nrvo-dev.local.md')).data.allocations ?? {},
      {},
    );
    assert.equal(readSettings(worktreeSettingsPath(wt)).data.stack, 'down');
  } finally {
    await killTree(recorded);
  }
});

const PORTS = portsOf(20000);
const MARKER = '.nrvo-fixture-complete';

// A cached fixture folder: dump.pgc and one object.
function fixtureDirIn(root) {
  const dir = join(root, 'fx');
  mkdirSync(join(dir, 'objects', 'shows'), { recursive: true });
  writeFileSync(join(dir, 'dump.pgc'), 'dump');
  writeFileSync(join(dir, 'objects', 'shows', 'a.txt'), 'obj');
  return dir;
}

function upStubs(root, wt, over = {}, dockerState = {}) {
  const spawned = [];
  let pid = 4_000_000;
  const fixtureDir = fixtureDirIn(root);
  const r = stubs(
    {
      cwd: wt,
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: 'postgres://x/autologger',
        S3_BUCKET: 'user-bucket',
        EMBED_URL: 'http://e',
      },
      ensureFixture: async (_r, app) => ({ key: `k-${app}`, dir: fixtureDir }),
      allocateBlock: async () => PORTS,
      spawnDetached: (cmd, args, opts) => {
        spawned.push({ cmd, args, opts });
        return ++pid;
      },
      isAlive: (p) => p > 4_000_000,
      ...over,
    },
    dockerState,
  );
  return { ...r, spawned, fixtureDir };
}

test('up creates the project, restores the fixture and starts the apps with an explicit env', async () => {
  const { root, wt } = tempRepo();
  let recordedFirst = null;
  const r = upStubs(root, wt);
  const run = r.deps.run;
  r.deps.run = async (cmd, args, opts) => {
    if (recordedFirst === null && args[0] === 'compose')
      recordedFirst = readSettings(worktreeSettingsPath(wt))?.data ?? {};
    return run(cmd, args, opts);
  };
  const code = await main(
    ['up', '--apps', 'autologger', '--data-dir', join(root, 'data'), '--json'],
    r.deps,
  );
  assert.equal(code, 0, r.err.join(''));
  assert.equal(recordedFirst.project, P(wt), 'recorded before the first compose command');
  assert.equal(recordedFirst.stack, 'creating');
  // compose: our project, the plugin's compose file, the worktree's labels and ports
  const [upCall] = r.docker.compose('up');
  assert.equal(upCall.args[2], P(wt));
  assert.ok(upCall.args[4].endsWith('/plugins/nrvo-dev/scripts/stack.compose.yaml'));
  assert.equal(upCall.opts.env.NRVO_OWNER_LABEL, 'nrvo.dev.worktree=agent-t1');
  assert.equal(upCall.opts.env.NRVO_DETAIL_LABEL, `nrvo.dev.path=${wt}`);
  assert.equal(upCall.opts.env.NRVO_REPO_LABEL, `nrvo.dev.repo=${root}`);
  assert.equal(upCall.opts.env.NRVO_PG_PORT, '20004');
  assert.equal(upCall.opts.env.NRVO_S3_PORT, '20005');
  // database restored under a temporary name, then renamed
  const restore = r.docker.exec('pg_restore')[0];
  assert.ok(restore.args.includes('wt_agent_t1_autologger_restoring'));
  assert.equal(restore.opts.stdinFile, join(r.fixtureDir, 'dump.pgc'));
  const dbs = r.docker.state.dbs[P(wt)];
  assert.ok(dbs.has('wt_agent_t1_autologger'));
  assert.ok(dbs.has('wt_agent_t1_test'));
  assert.ok(!dbs.has('wt_agent_t1_autologger_restoring'));
  assert.deepEqual(
    r.s3.ops.filter((o) => o[1] !== 'nrvo-ready'),
    [
      ['create', 'wt-agent-t1-autologger'],
      ['put', 'wt-agent-t1-autologger', 'shows/a.txt'],
      ['put', 'wt-agent-t1-autologger', MARKER],
    ],
  );
  // processes
  assert.deepEqual(
    r.spawned.map((s) => s.args.find((a) => a.includes(wt))),
    [
      join(wt, 'apps/autologger/server/src/main.ts'),
      join(wt, 'apps/autologger/server/src/worker/main.ts'),
      join(wt, 'node_modules/vite/bin/vite.js'),
    ],
  );
  const env = r.spawned[0].opts.env;
  assert.equal(env.PORT, '20000');
  assert.equal(env.DATABASE_URL, 'postgres://nrvo:nrvo@127.0.0.1:20004/wt_agent_t1_autologger');
  assert.equal(env.S3_ENDPOINT, 'http://127.0.0.1:20005');
  assert.equal(env.S3_BUCKET, 'wt-agent-t1-autologger');
  assert.equal(env.S3_ACCESS_KEY_ID, 'nrvo');
  assert.equal(env.S3_SECRET_ACCESS_KEY, 'nrvo-secret');
  assert.equal(env.S3_FORCE_PATH_STYLE, '1');
  assert.equal(env.EMBED_URL, '');
  assert.equal(env.DEV_LOGIN, '1');
  assert.equal(env.STT_RERUN_MAX, '0');
  assert.equal(r.spawned[1].opts.env.STT_RERUN_MAX, '0');
  assert.equal(env.PUBLIC_URL, 'http://localhost:20001');
  assert.equal(r.spawned[2].opts.env.API_URL, 'http://localhost:20000');
  assert.equal(r.spawned[2].opts.env.S3_BUCKET, undefined, 'the user bucket is scrubbed');
  assert.deepEqual(r.spawned[2].args.slice(-3), ['--port', '20001', '--strictPort']);
  assert.ok(r.spawned[0].opts.log.startsWith(join(wt, '.claude', 'nrvo-dev', 'logs')));
  // settings
  const s = readSettings(worktreeSettingsPath(wt)).data;
  assert.equal(s.stack, 'up');
  assert.equal(s.project, P(wt));
  assert.deepEqual(s.dbs, { autologger: 'wt_agent_t1_autologger' });
  assert.deepEqual(s.buckets, { autologger: 'wt-agent-t1-autologger' });
  assert.equal(s.db, undefined);
  assert.deepEqual(s.apps, ['autologger']);
  assert.equal(s.ports.pg, 20004);
  assert.deepEqual(Object.values(s.pids), [4_000_001, 4_000_002, 4_000_003]);
  assert.equal(s.fixture_key.autologger, 'k-autologger');
  assert.equal(s.test_db, 'wt_agent_t1_test');
  // summary
  const json = JSON.parse(r.out.join(''));
  assert.deepEqual(Object.keys(json), SUMMARY_KEYS);
  assert.equal(json.test_database_url, 'postgres://nrvo:nrvo@127.0.0.1:20004/wt_agent_t1_test');
  assert.deepEqual(json.test_db, { name: 'wt_agent_t1_test' });
  assert.equal(json.project, P(wt));
  assert.deepEqual(json.containers.postgres, {
    name: `${P(wt)}-postgres-1`,
    id: json.containers.postgres.id,
    state: 'running',
  });
  assert.equal(json.containers.s3.state, 'running');
  assert.deepEqual(json.postgres, { port: 20004, user: 'nrvo', password: 'nrvo' });
  assert.deepEqual(json.s3, {
    endpoint: 'http://127.0.0.1:20005',
    key: 'nrvo',
    secret: 'nrvo-secret',
  });
  assert.deepEqual(json.databases, { autologger: 'wt_agent_t1_autologger' });
  assert.deepEqual(json.buckets, { autologger: 'wt-agent-t1-autologger' });
  assert.equal(json.urls.autologger.web, 'http://localhost:20001');
  assert.deepEqual(Object.keys(json.fixture.autologger), ['key', 'answers', 'repo_answers']);
  assert.equal(json.fixture.autologger.answers, join(r.fixtureDir, 'answers.json'));
  assert.ok(!existsSync(join(wt, '.env')), 'no env file written');
});

const SUMMARY_KEYS = [
  'worktree',
  'path',
  'stack',
  'apps',
  'project',
  'containers',
  'postgres',
  's3',
  'databases',
  'buckets',
  'ports',
  'pids',
  'urls',
  'fixture',
  'test_db',
  'test_database_url',
  'sign_in',
  'logs',
];

test('up again repairs: stopped s3 restarted, existing database and bucket kept, a missing one restored, dead processes restarted', async () => {
  const { root, wt } = tempRepo();
  const project = P(wt);
  writeSettings(worktreeSettingsPath(wt), {
    stack: 'up',
    apps: ['autologger', 'study'],
    project,
    ports: PORTS,
    pids: {
      'autologger-server': 4_500_001, // alive: kept
      'autologger-worker': 4_500_002, // dead: restarted
      'autologger-web': 4_500_003, // alive: kept
      'study-server': 4_500_004, // leader dead, group alive: replaced
    },
  });
  const killed = [];
  const r = upStubs(
    root,
    wt,
    {
      isAlive: (p) => [4_500_001, 4_500_003].includes(p) || (p > 4_000_000 && p < 4_100_000),
      groupMembers: (p) => (p === 4_500_004 ? [4_500_104] : []),
      cmdlineOf: (p) => `node ${wt}/apps/x ${p}`,
      killTree: async (p) => killed.push(p),
    },
    {
      containers: [
        stackContainer(project, 'postgres', { worktree: 'agent-t1', path: wt, repo: root }),
        stackContainer(project, 's3', {
          worktree: 'agent-t1',
          path: wt,
          repo: root,
          state: 'exited',
        }),
      ],
      dbs: { [project]: ['postgres', 'wt_agent_t1_autologger', 'wt_agent_t1_test'] },
    },
  );
  r.s3.store.set(
    'wt-agent-t1-autologger',
    new Map([
      ['mine', Buffer.from('lead data')],
      [MARKER, Buffer.from('')],
    ]),
  );
  const code = await main(
    ['up', '--apps', 'autologger,study', '--data-dir', join(root, 'data'), '--json'],
    r.deps,
  );
  assert.equal(code, 0, r.err.join(''));
  assert.equal(r.docker.compose('up').length, 1, 'compose up again (starts the stopped s3)');
  assert.equal(r.docker.state.containers.find((c) => c.service === 's3').state, 'running');
  assert.equal(r.docker.compose('down').length, 0);
  assert.equal(
    r.docker.exec('dropdb').filter((c) => c.args.at(-1) === 'wt_agent_t1_autologger').length,
    0,
  );
  const restores = r.docker
    .exec('pg_restore')
    .map((c) => c.args.find((a) => a.endsWith('_restoring')));
  assert.deepEqual(restores, ['wt_agent_t1_study_restoring'], 'only the missing database');
  assert.ok(r.docker.state.dbs[project].has('wt_agent_t1_study'));
  assert.equal(
    r.docker.exec('createdb').filter((c) => c.args.at(-1) === 'wt_agent_t1_test').length,
    0,
  );
  assert.deepEqual(
    [...r.s3.store.get('wt-agent-t1-autologger').keys()],
    ['mine', MARKER],
    'bucket kept as is',
  );
  assert.ok(r.s3.store.get('wt-agent-t1-study').has('shows/a.txt'), 'missing bucket filled');
  assert.deepEqual(killed, [4_500_004]);
  assert.deepEqual(
    r.spawned.map((s) => basename(s.opts.log)),
    ['autologger-worker.log', 'study-server.log', 'study-worker.log', 'study-web.log'],
  );
  const pids = readSettings(worktreeSettingsPath(wt)).data.pids;
  assert.equal(pids['autologger-server'], 4_500_001);
  assert.equal(pids['autologger-web'], 4_500_003);
  assert.equal(pids['autologger-worker'], 4_000_001);
  const json = JSON.parse(r.out.join(''));
  assert.ok(json.test_database_url);
});

test('up refuses (exit 3) a project whose containers are labelled for another worktree', async () => {
  const { root, wt } = tempRepo();
  const r = upStubs(
    root,
    wt,
    {},
    {
      containers: [
        stackContainer(P(wt), 'postgres', {
          worktree: 'agent-other',
          path: '/w/agent-other',
        }),
      ],
    },
  );
  assert.equal(await main(['up', '--apps', 'study', '--data-dir', join(root, 'd')], r.deps), 3);
  assert.equal(r.docker.compose('up').length, 0);
  assert.equal(r.docker.compose('down').length, 0);
});

test('up exits 5, tails the container logs and removes a new project when compose fails', async () => {
  const { root, wt } = tempRepo();
  const r = upStubs(
    root,
    wt,
    {},
    {
      fail: (_c, args) =>
        args[0] === 'compose' && args.includes('up') && new Error('port is already allocated'),
    },
  );
  assert.equal(await main(['up', '--apps', 'study', '--data-dir', join(root, 'd')], r.deps), 5);
  const err = r.err.join('');
  assert.match(err, /port is already allocated/);
  assert.match(err, /fake logs of nrvo-wt-agent-t1/);
  const [downCall] = r.docker.compose('down');
  assert.ok(downCall.args.includes('-v'), 'a new project goes with its volumes');
  assert.equal(r.spawned.length, 0);
  assert.equal(readSettings(worktreeSettingsPath(wt)).data.stack, 'failed');
});

test('up and fixture check Docker first: exit 5 "Docker is not running", before any fixture build', async () => {
  const { root, wt } = tempRepo();
  const docker = {
    fail: (cmd) =>
      cmd === 'docker' &&
      new Error('Cannot connect to the Docker daemon\nat unix:///var/run/docker.sock'),
  };
  let fixtures = 0;
  let allocated = 0;
  const r = upStubs(
    root,
    wt,
    {
      ensureFixture: async () => {
        fixtures++;
        throw new Error('a long build');
      },
      allocateBlock: async () => {
        allocated++;
        return PORTS;
      },
    },
    docker,
  );
  assert.equal(await main(['up', '--apps', 'study', '--data-dir', join(root, 'd')], r.deps), 5);
  assert.match(r.err.join(''), /^Docker is not running: Cannot connect to the Docker daemon\n$/);
  assert.deepEqual([fixtures, allocated], [0, 0]);
  assert.deepEqual(
    r.calls.map((c) => `${c.cmd} ${c.args[0]}`),
    ['docker info'],
  );
  assert.equal(existsSync(worktreeSettingsPath(wt)), false, 'nothing recorded');
  const f = upStubs(root, wt, { ensureFixture: r.deps.ensureFixture }, docker);
  assert.equal(await main(['fixture', '--data-dir', join(root, 'd')], f.deps), 5);
  assert.match(f.err.join(''), /^Docker is not running: Cannot connect to the Docker daemon\n$/);
  assert.equal(fixtures, 0);
});

test('up fills a bucket left incomplete by an interrupted upload, and marks it complete', async () => {
  const { root, wt } = tempRepo();
  let interrupt = true;
  const r = upStubs(root, wt);
  writeFileSync(join(r.fixtureDir, 'objects', 'shows', 'b.txt'), 'obj b');
  const put = r.s3.put;
  r.s3.put = async (b, k, body) => {
    if (interrupt && k === 'shows/b.txt') throw new Error('connection reset');
    return put(b, k, body);
  };
  const args = ['up', '--apps', 'autologger', '--data-dir', join(root, 'd')];
  assert.equal(await main(args, r.deps), 1);
  assert.match(r.err.join(''), /connection reset/);
  const bucket = r.s3.store.get('wt-agent-t1-autologger');
  assert.ok(bucket, 'the bucket was created');
  assert.equal(bucket.has(MARKER), false, 'not marked complete');
  assert.equal(bucket.has('shows/b.txt'), false);
  interrupt = false;
  r.s3.ops.length = 0;
  assert.equal(await main(args, r.deps), 0, r.err.join(''));
  assert.deepEqual(
    [...bucket.keys()].sort(),
    [MARKER, 'shows/a.txt', 'shows/b.txt'].sort(),
    'every object put again, then the marker',
  );
  assert.deepEqual(r.s3.ops.filter((o) => o[0] === 'put' && o[1] !== 'nrvo-ready').at(-1), [
    'put',
    'wt-agent-t1-autologger',
    MARKER,
  ]);
  // a third up finds the marker and puts nothing
  r.s3.ops.length = 0;
  assert.equal(await main(args, r.deps), 0);
  assert.deepEqual(
    r.s3.ops.filter((o) => o[1] === 'wt-agent-t1-autologger'),
    [],
  );
});

test('up keeps the nrvo-dev 4.0 keys under legacy, says where they are, and down leaves them', async () => {
  const { root, wt } = tempRepo();
  writeSettings(
    worktreeSettingsPath(wt),
    {
      feature: 'f',
      stack: 'down',
      apps: ['autologger'],
      db: 'wt_agent_t1',
      bucket: 'wt-agent-t1',
      storage: { autologger: true, study: false },
      pids: {},
    },
    '# Brief\n',
  );
  const r = upStubs(root, wt);
  const args = ['up', '--apps', 'autologger', '--data-dir', join(root, 'd')];
  assert.equal(await main(args, r.deps), 0, r.err.join(''));
  const legacy = {
    db: 'wt_agent_t1',
    bucket: 'wt-agent-t1',
    storage_autologger: true,
    storage_study: false,
  };
  const after = readSettings(worktreeSettingsPath(wt));
  assert.deepEqual(after.data.legacy, legacy);
  for (const k of ['db', 'bucket', 'storage']) assert.equal(after.data[k], undefined, k);
  assert.equal(after.body.trim(), '# Brief');
  assert.match(
    r.err.join(''),
    /left from nrvo-dev 4\.0: database wt_agent_t1, bucket wt-agent-t1 in the main stack's containers; see issue #618/,
  );
  // a second up keeps them
  assert.equal(await main(args, r.deps), 0, r.err.join(''));
  assert.deepEqual(readSettings(worktreeSettingsPath(wt)).data.legacy, legacy);
  // down neither touches them nor drops them
  const d = stubs({ cwd: wt, isAlive: () => false, killTree: async () => {} }, r.docker.state);
  assert.equal(await main(['down'], d.deps), 0, d.err.join(''));
  const down = readSettings(worktreeSettingsPath(wt)).data;
  assert.deepEqual(down.legacy, legacy);
  assert.equal(down.stack, 'down');
  assert.ok(
    d.calls.every((c) => !c.args.some((a) => /^wt[_-]agent[_-]t1$/.test(String(a)))),
    'no command names the legacy database or bucket',
  );
});

test('up exits 5 and tails the process and container logs when the health check fails', async () => {
  const { root, wt } = tempRepo();
  const fixtureDir = fixtureDirIn(root);
  let pid = 4_100_000;
  const killed = [];
  const { deps, err, docker } = stubs({
    cwd: wt,
    ensureFixture: async () => ({ key: 'k1', dir: fixtureDir }),
    allocateBlock: async () => PORTS,
    spawnDetached: (_c, _a, opts) => {
      execFileSync('sh', ['-c', `echo boom-${pid} >> '${opts.log}'`]);
      return ++pid;
    },
    isAlive: () => true,
    health: async () => false,
    healthTimeoutMs: 50,
    killTree: async (p) => killed.push(p),
  });
  const code = await main(['up', '--apps', 'autologger', '--data-dir', join(root, 'd')], deps);
  assert.equal(code, 5);
  assert.match(err.join(''), /boom-4100000/);
  assert.match(err.join(''), /fake logs of nrvo-wt-agent-t1/);
  assert.equal(killed.length, 3);
  assert.equal(docker.compose('down').length, 0, 'containers kept for inspection');
  assert.equal(readSettings(worktreeSettingsPath(wt)).data.stack, 'failed');
});

// Labelled projects: one of a gone worktree of this repo, one of this repo at a path outside its
// worktree folder and not allocated (not provably ours), a fixture build with a dead and one with
// a live builder.
const LOST = '/nonexistent/agent-lost';
function pruneDocker(root) {
  const gone = join(root, '.claude', 'worktrees', 'agent-gone');
  const vol = (project, extra) => ({ name: `${project}_pgdata`, project, ...extra });
  return {
    containers: [
      stackContainer(P(gone), 'postgres', { worktree: 'agent-gone', path: gone, repo: root }),
      stackContainer(P(LOST), 's3', {
        worktree: 'agent-lost',
        path: LOST,
        repo: root,
        state: 'exited',
      }),
    ],
    volumes: [
      vol('nrvo-fixture-build-study', {
        role: 'fixture-build',
        fixture_build: 'study',
        pid: '2147483646',
      }),
      vol('nrvo-fixture-build-autologger', {
        role: 'fixture-build',
        fixture_build: 'autologger',
        pid: String(process.pid),
      }),
    ],
  };
}

test('prune without --yes changes nothing and lists the projects it would remove', async () => {
  const { root, wt } = tempRepo();
  finishedLongAgo(wt);
  const mainFile = join(root, '.claude', 'nrvo-dev.local.md');
  writeSettings(mainFile, {
    port_range: '20000-20999',
    allocations: { 'agent-gone': 20010 },
  });
  const before = readFileSync(mainFile, 'utf8');
  const { deps, calls, out } = stubs({ cwd: root }, pruneDocker(root));
  assert.equal(await main(['prune', '--json'], deps), 0);
  const json = JSON.parse(out.join(''));
  assert.deepEqual(json.orphans, ['agent-gone']);
  assert.deepEqual(json.worktrees, ['agent-t1']);
  assert.deepEqual(
    json.containers.map((c) => c.project),
    [P(join(root, '.claude', 'worktrees', 'agent-gone')), 'nrvo-fixture-build-study'],
  );
  assert.deepEqual(
    json.foreign.map((f) => f.project),
    [P(LOST)],
  );
  assert.deepEqual(changes(calls), []);
  assert.equal(readFileSync(mainFile, 'utf8'), before);
  assert.ok(existsSync(wt));
});

test('prune keeps worktrees with unpushed commits or changes', async () => {
  const { root, wt } = tempRepo();
  finishedLongAgo(wt);
  git(wt, 'commit', '-q', '--allow-empty', '-m', 'local work');
  const { deps, calls, out } = stubs({ cwd: root });
  assert.equal(await main(['prune', '--yes', '--json'], deps), 0);
  assert.deepEqual(JSON.parse(out.join('')).worktrees, []);
  assert.ok(existsSync(wt));
  assert.deepEqual(changes(calls), []);
});

test('prune --yes removes the projects of gone worktrees and dead fixture builds, and clean worktrees', async () => {
  const { root, wt } = tempRepo();
  finishedLongAgo(wt);
  const state = pruneDocker(root);
  state.containers.push(
    stackContainer(P(wt), 'postgres', { worktree: 'agent-t1', path: wt, repo: root }),
  );
  const mainFile = join(root, '.claude', 'nrvo-dev.local.md');
  writeSettings(mainFile, { port_range: '20000-20999', allocations: { 'agent-gone': 20010 } });
  const { deps, docker, out } = stubs({ cwd: root }, state);
  assert.equal(await main(['prune', '--yes', '--json'], deps), 0);
  const downs = docker.compose('down').map((c) => c.args[2]);
  assert.deepEqual(
    downs.sort(),
    ['nrvo-fixture-build-study', P(join(root, '.claude', 'worktrees', 'agent-gone')), P(wt)].sort(),
  );
  assert.ok(docker.compose('down').every((c) => c.args.includes('-v')));
  assert.deepEqual(
    docker.state.volumes.map((v) => v.project),
    ['nrvo-fixture-build-autologger'],
    'a live builder is kept',
  );
  // this repo's project outside its worktree folder, not allocated: listed, not removed
  assert.deepEqual(
    docker.state.containers.map((c) => c.project),
    [P(LOST)],
  );
  const json = JSON.parse(out.join(''));
  assert.match(
    json.warnings.join('\n'),
    new RegExp(
      `docker compose -p ${P(LOST)} -f \\S+/stack\\.compose\\.yaml --project-directory \\S+ --env-file /dev/null down -v`,
    ),
  );
  assert.equal(existsSync(wt), false);
  assert.deepEqual(readSettings(mainFile).data.allocations ?? {}, {});
});

test('prune --yes lists the projects of another repo (or of no repo), and removes none of them', async () => {
  const { root } = tempRepo();
  const other = '/other/repo';
  const theirs = join(other, '.claude', 'worktrees', 'agent-f');
  const unlabelled = join(root, '.claude', 'worktrees', 'agent-u');
  const mainFile = join(root, '.claude', 'nrvo-dev.local.md');
  writeSettings(mainFile, { allocations: { 'agent-f': 20010, 'agent-u': 20020 } });
  const { deps, docker, out } = stubs(
    { cwd: root },
    {
      containers: [
        stackContainer(P(theirs), 'postgres', { worktree: 'agent-f', path: theirs, repo: other }),
        stackContainer(P(unlabelled), 'postgres', { worktree: 'agent-u', path: unlabelled }),
      ],
    },
  );
  assert.equal(await main(['prune', '--yes', '--json'], deps), 0);
  assert.equal(docker.compose('down').length, 0, 'nothing removed');
  assert.equal(docker.state.containers.length, 2);
  const json = JSON.parse(out.join(''));
  assert.deepEqual(json.containers, []);
  assert.deepEqual(json.foreign, [
    {
      project: P(theirs),
      worktree: 'agent-f',
      path: theirs,
      repo: other,
      command: `docker compose -p ${P(theirs)} -f ${COMPOSE_FILE} --project-directory ${dirname(COMPOSE_FILE)} --env-file /dev/null down -v`,
    },
    {
      project: P(unlabelled),
      worktree: 'agent-u',
      path: unlabelled,
      repo: null,
      command: `docker compose -p ${P(unlabelled)} -f ${COMPOSE_FILE} --project-directory ${dirname(COMPOSE_FILE)} --env-file /dev/null down -v`,
    },
  ]);
  for (const f of json.foreign)
    assert.ok(
      json.warnings.some((w) => w.includes(f.command)),
      f.project,
    );
});

test('down without a recorded project removes the derived project when its labels are ours', async () => {
  const { root, wt } = tempRepo();
  writeSettings(join(root, '.claude', 'nrvo-dev.local.md'), { allocations: { 'agent-t1': 20000 } });
  const ours = { worktree: 'agent-t1', path: wt, repo: root };
  const r = stubs(
    { cwd: wt },
    { containers: ['postgres', 's3'].map((svc) => stackContainer(P(wt), svc, ours)) },
  );
  assert.equal(await main(['down', '--json'], r.deps), 0, r.err.join(''));
  assert.deepEqual(
    r.docker.compose('down').map((c) => c.args[2]),
    [P(wt)],
  );
  assert.equal(r.docker.state.containers.length, 0);
  assert.equal(JSON.parse(r.out.join('')).project, P(wt));
  assert.deepEqual(
    readSettings(join(root, '.claude', 'nrvo-dev.local.md')).data.allocations ?? {},
    {},
  );
  // labelled for another repo: refused, nothing removed
  const foreign = stubs(
    { cwd: wt },
    { containers: [stackContainer(P(wt), 'postgres', { ...ours, repo: '/other/repo' })] },
  );
  assert.equal(await main(['down'], foreign.deps), 3);
  assert.deepEqual(changes(foreign.calls), []);
  // no project at all: nothing to remove
  const none = stubs({ cwd: wt });
  assert.equal(await main(['down'], none.deps), 0);
  assert.equal(none.docker.compose('down').length, 0);
});

test('prune keeps a removable worktree whose project is labelled for another path', async () => {
  const { root, wt } = tempRepo();
  finishedLongAgo(wt);
  const { deps, docker, out } = stubs(
    { cwd: root },
    {
      containers: [
        stackContainer(P(wt), 'postgres', {
          worktree: 'agent-t1',
          path: root,
          repo: root,
        }),
      ],
    },
  );
  assert.equal(await main(['prune', '--yes', '--json'], deps), 0);
  const json = JSON.parse(out.join(''));
  assert.deepEqual(json.worktrees, []);
  assert.equal(docker.compose('down').length, 0);
  assert.ok(existsSync(wt));
  assert.match(json.warnings.join('\n'), /labelled for agent-t1 at /);
});

test('unknown command is a usage error', async () => {
  const { root } = tempRepo();
  const { deps } = stubs({ cwd: root });
  assert.equal(await main(['nope'], deps), 2);
  assert.equal(await main(['up', '--apps', 'other', '--data-dir', '/x'], deps), 2);
});

test('EVAL_NRVO_STACK_STUB makes up and down print a summary of the real shape and change nothing', async () => {
  const { wt } = tempRepo();
  const { deps, calls, out } = stubs({ cwd: wt, env: { EVAL_NRVO_STACK_STUB: '1' } });
  assert.equal(await main(['up', '--data-dir', '/x', '--apps', 'autologger', '--json'], deps), 0);
  const s = JSON.parse(out.join(''));
  assert.deepEqual(Object.keys(s), [...SUMMARY_KEYS, 'stub']);
  assert.equal(s.stack, 'up');
  assert.equal(s.stub, true);
  assert.equal(s.worktree, 'agent-t1');
  assert.equal(s.project, P(wt));
  assert.deepEqual(Object.keys(s.urls), ['autologger']);
  assert.deepEqual(Object.keys(s.ports), [
    'autologger_api',
    'autologger_web',
    'study_api',
    'study_web',
    'pg',
    's3',
  ]);
  assert.equal(s.test_database_url, 'postgres://nrvo:nrvo@127.0.0.1:20004/wt_agent_t1_test');
  assert.equal(s.containers.postgres.state, 'running');
  assert.equal(await main(['down', '--json'], deps), 0);
  assert.deepEqual(calls, []);
  assert.equal(existsSync(worktreeSettingsPath(wt)), false);
});

test('status --json gives the urls, ports and container states of each stack', async () => {
  const { root, wt } = tempRepo();
  const live = sleeper(wt);
  try {
    writeSettings(join(root, '.claude', 'nrvo-dev.local.md'), {
      allocations: { 'agent-t1': 20000 },
    });
    writeSettings(worktreeSettingsPath(wt), {
      stack: 'up',
      apps: ['autologger', 'study'],
      project: P(wt),
      ports: PORTS,
      pids: { 'autologger-server': live },
    });
    const { deps, out, calls } = stubs(
      { cwd: root, health: async () => false },
      {
        containers: [
          stackContainer(P(wt), 'postgres', { worktree: 'agent-t1', path: wt, repo: root }),
          stackContainer(P(wt), 's3', {
            worktree: 'agent-t1',
            path: wt,
            repo: root,
            state: 'exited',
          }),
        ],
      },
    );
    assert.equal(await main(['status', '--json'], deps), 0);
    const [s] = JSON.parse(out.join('')).stacks;
    assert.deepEqual(s.urls, {
      autologger: { web: 'http://localhost:20001', api: 'http://localhost:20000' },
      study: { web: 'http://localhost:20003', api: 'http://localhost:20002' },
    });
    assert.equal(s.project, P(wt));
    assert.deepEqual(s.ports, PORTS);
    assert.equal(s.containers.postgres.name, `${P(wt)}-postgres-1`);
    assert.equal(s.containers.postgres.state, 'running');
    assert.equal(s.containers.s3.name, `${P(wt)}-s3-1`);
    assert.equal(s.containers.s3.state, 'exited');
    assert.deepEqual(changes(calls), []);
    const text = stubs({ cwd: root, health: async () => false }, { containers: [] });
    assert.equal(await main(['status'], text.deps), 0);
    assert.match(text.out.join(''), /ports 20000-20005 {2}pg 20004 s3 20005 .* containers none/);
  } finally {
    await killTree(live);
  }
});

function deadLeaderStack(wt) {
  writeSettings(worktreeSettingsPath(wt), {
    stack: 'up',
    apps: ['autologger'],
    project: P(wt),
    pids: { 'autologger-server': 4_200_000 },
  });
}

test('down kills the group of a dead leader whose members all run in the worktree', async () => {
  const { wt } = tempRepo();
  deadLeaderStack(wt);
  const killed = [];
  const { deps, calls } = stubs({
    cwd: wt,
    isAlive: () => false,
    groupMembers: (pgid) => (pgid === 4_200_000 ? [4_200_001, 4_200_002] : []),
    cmdlineOf: (pid) => `node ${wt}/apps/autologger/server/src/main.ts ${pid}`,
    killTree: async (pid) => killed.push(pid),
  });
  assert.equal(await main(['down'], deps), 0);
  assert.deepEqual(killed, [4_200_000]);
  assert.ok(calls.some((c) => c.args.includes('down')));
});

test('down refuses a dead leader whose group has a foreign member', async () => {
  const { wt } = tempRepo();
  deadLeaderStack(wt);
  const killed = [];
  const { deps, calls } = stubs({
    cwd: wt,
    isAlive: () => false,
    groupMembers: () => [4_200_001, 4_200_002],
    cmdlineOf: (pid) => (pid === 4_200_001 ? `node ${wt}/x.ts` : `node ${wt}-other/x.ts`),
    killTree: async (pid) => killed.push(pid),
  });
  assert.equal(await main(['down'], deps), 3);
  assert.deepEqual(killed, []);
  assert.deepEqual(changes(calls), []);
});

test('prune --yes keeps worktrees without a settings file, still working, or finished minutes ago', async () => {
  const { root, wt } = tempRepo();
  const prune = async () => {
    const r = stubs({ cwd: root });
    assert.equal(await main(['prune', '--yes', '--json'], r.deps), 0);
    return JSON.parse(r.out.join('')).worktrees;
  };
  assert.deepEqual(await prune(), [], 'no settings file');
  assert.ok(existsSync(wt));
  writeSettings(worktreeSettingsPath(wt), { feature: 'f', status: 'building' });
  assert.deepEqual(await prune(), [], 'status building');
  writeSettings(worktreeSettingsPath(wt), { feature: 'f', status: 'done' });
  utimesSync(
    worktreeSettingsPath(wt),
    new Date(Date.now() - 2 * 60_000),
    new Date(Date.now() - 2 * 60_000),
  );
  assert.deepEqual(await prune(), [], 'done but 2 minutes old');
  assert.ok(existsSync(wt));
  finishedLongAgo(wt);
  assert.deepEqual(await prune(), ['agent-t1'], 'done and old');
  assert.equal(existsSync(wt), false);
});

test('up always lets ensureNodeModules check the stamp, even with node_modules present', async () => {
  const { root, wt } = tempRepo();
  mkdirSync(join(wt, 'node_modules'));
  const fixtureDir = fixtureDirIn(root);
  let ensured = 0;
  let pid = 4_300_000;
  const { deps } = stubs({
    cwd: wt,
    ensureNodeModules: async () => {
      ensured++;
    },
    ensureFixture: async () => ({ key: 'k1', dir: fixtureDir }),
    allocateBlock: async () => PORTS,
    spawnDetached: () => ++pid,
    isAlive: () => true,
  });
  assert.equal(await main(['up', '--apps', 'autologger', '--data-dir', join(root, 'd')], deps), 0);
  assert.equal(ensured, 1);
});

test('no stack command names a user container or port, or runs docker exec', () => {
  assert.ok(allCalls.flat().some((c) => c.cmd === 'docker'));
  for (const calls of allCalls) assertNoUserContainers(calls);
});
