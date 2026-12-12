#!/usr/bin/env node
// Per-worktree dev stacks: a worktree's own copy of the apps on fixture data.
//
//   node stack.mjs up      [--apps autologger,study] [--data-dir <dir>] [--ref <git ref>] [--json]
//   node stack.mjs down    [--json]
//   node stack.mjs status  [--json]
//   node stack.mjs prune   [--yes] [--json]
//   node stack.mjs fixture [--apps ...] [--data-dir <dir>] [--ref <git ref>] [--rebuild] [--json]
//
// Exit codes: 0 ok, 1 error, 2 usage, 3 not ours (refused, nothing changed), 4 wrong place (up and
// down run inside a worktree), 5 Docker is not running (up and fixture check first) or a failed
// health check (logs tailed to stderr).
//
// A stack is the worktree's own Docker Compose project `nrvo-wt-<name>-<8 hex of the sha256 of the
// worktree path>` (stack.compose.yaml: Postgres nrvo-postgres:17-pgvector and SeaweedFS S3 on
// 127.0.0.1, ports pg = base+4 and s3 = base+5 of its port block, labelled nrvo.dev.worktree /
// nrvo.dev.path / nrvo.dev.repo (the main checkout's root), data on named volumes) holding the app
// databases wt_<name>_<app> (restored from the cached fixture dump), the buckets wt-<name>-<app>
// (the fixture objects, then the marker object .nrvo-fixture-complete) and the empty test
// database wt_<name>_test; plus detached node processes (API, worker, Vite per app) on the
// block's other ports. Re-running `up` repairs (starts stopped containers, recreates a missing
// database, test database or incomplete bucket, restarts dead processes) and keeps the data;
// `down` removes the project with its volumes (the recorded one, else the derived one when its
// labels are ours). Its state lives in the worktree settings (`stack`, `apps`, `project`, `dbs`,
// `buckets`, `ports`, `pids`, `fixture_key`, `test_db`; nrvo-dev 4.0's `db`, `bucket`, `storage`
// move under `legacy`), recorded before any container is created. Every project, process and
// database it touches passes assertOurs (and the containers' labels) first; `prune` removes only
// this repo's projects and lists any other. No code path names, starts, stops or execs into the
// user's containers (autologger-postgres-1, study-postgres-1, their S3), and none binds or writes
// to the user's ports
// (5173/18081/5183/8790, 54329/54339, 9000/9010); `status` only probes the main stack's web URLs.
// Docker is required.

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  byService,
  COMPOSE_FILE,
  composeDown,
  composeLogs,
  composeUp,
  dockerReady,
  ensureImage,
  FIXTURE_PROJECT,
  labelledProjects,
  PG,
  pgExec,
  projectContainers,
  projectVolumes,
  psql,
  S3,
  stackVars,
  waitForS3,
} from './lib/containers.mjs';
import { defaultRun, ensureFixture, ensureNodeModules } from './lib/fixture.mjs';
import { cmdlineOf, groupMembers, isAlive, killTree, spawnDetached } from './lib/processes.mjs';
import {
  allocateBlock,
  assertOurs,
  freeBlock,
  NotOursError,
  pathInCommand,
  portsOf,
  projectName,
  resourceNames,
} from './lib/resources.mjs';
import { makeS3 } from './lib/s3.mjs';
import {
  mainSettings,
  readSettings,
  repoRootOf,
  worktreeSettingsPath,
  writeSettings,
} from './lib/settings.mjs';

const pgUrl = (port, db) => `postgres://${PG.user}:${PG.password}@127.0.0.1:${port}/${db}`;
const s3Endpoint = (port) => `http://127.0.0.1:${port}`;

const APPS = {
  autologger: {
    server: 'apps/autologger/server',
    web: 'apps/autologger/web',
    main: 'src/main.ts',
    worker: 'src/worker/main.ts',
    api: 'autologger_api',
    webPort: 'autologger_web',
    apiUrlVar: 'API_URL',
    env: ({ api, web, db, pg, stt }) => ({
      PORT: String(api),
      DATABASE_URL: pgUrl(pg, db),
      PUBLIC_URL: `http://localhost:${web}`,
      DEV_LOGIN: '1',
      EMBED_URL: '',
      STT_URL: stt,
      STT_RERUN_MAX: '0', // never queue accurate (Nemotron) re-runs on the shared stt
    }),
  },
  study: {
    server: 'apps/study/server',
    web: 'apps/study/web',
    main: 'src/main.ts',
    worker: 'src/worker.ts',
    api: 'study_api',
    webPort: 'study_web',
    apiUrlVar: 'STUDY_API_URL',
    env: ({ api, web, db, pg, stt }) => ({
      STUDY_PORT: String(api),
      STUDY_DATABASE_URL: pgUrl(pg, db),
      STUDY_PUBLIC_URL: `http://localhost:${web}`,
      DEV_LOGIN: '1',
      EMBED_URL: '',
      STT_URL: stt,
    }),
  },
};

// Inherited settings that would point a worktree stack at the user's resources.
const SCRUB =
  /^(DATABASE_URL|STUDY_DATABASE_URL|PORT|STUDY_PORT|PUBLIC_URL|STUDY_PUBLIC_URL|API_URL|STUDY_API_URL|WEB_DIST|STUDY_WEB_DIST|DEV_LOGIN|S3_.*|EMBED_.*|STT_.*)$/;

const MAIN_STACK = { autologger: 'http://localhost:5173/', study: 'http://localhost:5183/' };
const SIGN_IN = 'fixture-owner@example.com (dev login)';

class Exit extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const usage = (m) => new Exit(2, m);

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const o = { cmd, apps: Object.keys(APPS), json: false, yes: false, rebuild: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const val = () => {
      const v = rest[++i];
      if (v === undefined || v.startsWith('--')) throw usage(`${a} needs a value`);
      return v;
    };
    if (a === '--json') o.json = true;
    else if (a === '--yes') o.yes = true;
    else if (a === '--rebuild') o.rebuild = true;
    else if (a === '--data-dir') o.dataDir = resolve(val());
    else if (a === '--ref') o.ref = val();
    else if (a === '--apps') {
      const apps = [...new Set(val().split(',').filter(Boolean))];
      for (const x of apps) if (!APPS[x]) throw usage(`unknown app: ${x}`);
      if (!apps.length) throw usage('--apps needs at least one app');
      o.apps = apps;
    } else throw usage(`unknown option: ${a}`);
  }
  if (!['up', 'down', 'status', 'prune', 'fixture'].includes(cmd))
    throw usage('usage: stack.mjs up|down|status|prune|fixture [options]');
  if ((cmd === 'up' || cmd === 'fixture') && !o.dataDir)
    throw usage(`${cmd} needs --data-dir <path> (the plugin's data folder)`);
  return o;
}

function where(cwd) {
  let loc;
  let top;
  try {
    loc = repoRootOf(cwd);
    top = realpathSync(
      execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim(),
    );
  } catch {
    throw new Exit(4, `${cwd} is not inside a git checkout`);
  }
  return { root: loc.root, isWorktree: loc.isWorktree, name: loc.worktreeName, top };
}

const mainFile = (root) => join(root, '.claude', 'nrvo-dev.local.md');
const pidsOf = (data) => Object.values(data?.pids ?? {}).filter(Number.isInteger);
const pick = (names, apps) => Object.fromEntries(apps.map((a) => [a, names?.[a] ?? null]));

// A recorded pid leads a process group: it is running while the leader or any member is alive
// (node --watch's server or Vite's esbuild can outlive their leader).
const running = (d, pid) => d.isAlive(pid) || d.groupMembers(pid).length > 0;

// Throws NotOursError unless `pid` (alive: assertOurs) or, with its leader gone, every live member
// of its group runs inside the worktree.
function assertGroupOurs(d, pid, wt) {
  if (d.isAlive(pid)) return assertOurs('pid', pid, wt);
  if (!wt.pids.includes(pid)) throw new NotOursError(`pid ${pid} is not recorded for ${wt.name}`);
  for (const m of d.groupMembers(pid))
    if (!pathInCommand(d.cmdlineOf(m), wt.path))
      throw new NotOursError(`process ${m} in group ${pid} does not run inside ${wt.path}`);
}

// Every container and volume of a project must carry this worktree's labels: its name, its path
// and this repo (the main checkout's root).
function assertLabelsOurs(items, name, path, repo) {
  for (const x of items)
    if (x.worktree !== name || x.path !== path || x.repo !== repo)
      throw new NotOursError(
        `${x.name ?? x.project} (project ${x.project}) is labelled for ${x.worktree || '-'} at ${x.path || '-'} in ${x.repo || '-'}, not ${name} at ${path} in ${repo}`,
      );
}

async function projectOurs(d, project, name, path, repo) {
  const items = [
    ...(await projectContainers(d.run, project)),
    ...(await projectVolumes(d.run, project)),
  ];
  assertLabelsOurs(items, name, path, repo);
  return items;
}

// One `docker info` before anything else: exit 5 "Docker is not running: <first line>".
async function requireDocker(d) {
  try {
    await dockerReady(d.run);
  } catch (e) {
    throw new Exit(5, e.message);
  }
}

// The marker object written after the last fixture object: a bucket without it is incomplete.
const FIXTURE_MARKER = '.nrvo-fixture-complete';

// nrvo-dev 4.0 kept `db`, `bucket` and `storage` (a map app -> bool) in the worktree settings for
// a stack inside the user's containers. They are kept under `legacy` (one level: storage
// flattened to storage_<app>) so a manual cleanup still finds them; nothing here touches them.
function legacyOf(data) {
  const legacy = { ...(data.legacy ?? {}) };
  if (data.db != null) legacy.db = data.db;
  if (data.bucket != null) legacy.bucket = data.bucket;
  if (data.storage && typeof data.storage === 'object')
    for (const [k, v] of Object.entries(data.storage)) legacy[`storage_${k}`] = v;
  else if (data.storage != null) legacy.storage = data.storage;
  return Object.keys(legacy).length ? legacy : null;
}

async function httpOk(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

function tail(file, lines = 40) {
  try {
    return readFileSync(file, 'utf8').split('\n').slice(-lines).join('\n');
  } catch {
    return '(no log)';
  }
}

function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}

export async function main(argv, deps = {}) {
  const d = {
    cwd: process.cwd(),
    env: process.env,
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
    run: defaultRun,
    ensureFixture,
    ensureNodeModules,
    allocateBlock,
    freeBlock,
    spawnDetached,
    isAlive,
    groupMembers,
    cmdlineOf,
    killTree,
    health: httpOk,
    healthTimeoutMs: 90_000,
    s3TimeoutMs: 120_000,
    s3For: (endpoint) => makeS3({ endpoint, key: S3.key, secret: S3.secret }),
    ...deps,
  };
  try {
    const o = parseArgs(argv);
    const here = where(d.cwd);
    if (d.env.EVAL_NRVO_STACK_STUB === '1' && (o.cmd === 'up' || o.cmd === 'down'))
      return evalStub(o, here, d);
    const cmds = { up, down, status, prune, fixture };
    return (await cmds[o.cmd](o, here, d)) ?? 0;
  } catch (e) {
    if (e instanceof Exit) {
      d.err(`${e.message}\n`);
      return e.code;
    }
    if (e instanceof NotOursError) {
      d.err(`refused: ${e.message}\n`);
      return 3;
    }
    d.err(`stack: ${e.message}\n`);
    return 1;
  }
}

// `claude plugin eval` cases set EVAL_NRVO_STACK_STUB=1 (a case's `execution.env`): `up` and
// `down` then print a fixed summary of the real shape and change nothing (no Docker, processes,
// ports or settings), so an agent that runs the stack can be evaluated in a scaffold repo.
function evalStub(o, here, d) {
  d.err('stack: EVAL_NRVO_STACK_STUB=1 is set: stub output, no stack was started or stopped\n');
  const name = here.name ?? basename(here.top);
  const names = resourceNames(name, here.top);
  const data = {
    stack: o.cmd,
    apps: o.apps,
    project: names.project,
    dbs: names.dbs,
    buckets: names.buckets,
    ports: portsOf(20000),
    pids: {},
    fixture_key: Object.fromEntries(o.apps.map((a) => [a, 'stub'])),
    test_db: names.testDbs[0],
  };
  const containers = Object.fromEntries(
    ['postgres', 's3'].map((s) => [
      s,
      { name: `${names.project}-${s}-1`, id: 'stub', state: 'running' },
    ]),
  );
  const s =
    o.cmd === 'up'
      ? { ...summary(data, here.top, name, { containers }), stub: true }
      : { worktree: name, stack: 'down', stub: true, killed: [], project: names.project };
  d.out(o.json ? `${JSON.stringify(s, null, 2)}\n` : `stack ${s.stack} (stub) for ${name}\n`);
  return 0;
}

async function up(o, here, d) {
  if (!here.isWorktree)
    throw new Exit(
      4,
      'stack up runs inside a worktree (.claude/worktrees/<name>), not the main checkout',
    );
  await requireDocker(d);
  const { root, top, name } = here;
  const names = resourceNames(name, top);
  const { project } = names;
  const testDb = names.testDbs[0];
  const file = worktreeSettingsPath(top);
  const prev = readSettings(file) ?? { data: {}, body: '' };
  const wt = { name, path: top, pids: pidsOf(prev.data) };
  assertOurs('project', project, wt);
  for (const app of o.apps) {
    assertOurs('db', names.dbs[app], wt);
    assertOurs('bucket', names.buckets[app], wt);
  }
  assertOurs('test_db', testDb, wt);
  if (prev.data.db != null && prev.data.project == null) {
    const alive = wt.pids.filter((p) => running(d, p));
    if (alive.length)
      throw new Exit(
        1,
        `a stack of the previous nrvo-dev version is running here (pids ${alive.join(', ')}): run stack down first`,
      );
  }

  const ports = await d.allocateBlock(root, name);
  const logDir = join(top, '.claude', 'nrvo-dev', 'logs');
  mkdirSync(logDir, { recursive: true });
  const log = join(logDir, 'containers.log');
  // no-op when the stamp matches the lock; copies or installs otherwise
  await d.ensureNodeModules(root, top, { run: d.run, log: join(logDir, 'install.log') });

  const settings = mainSettings(root);
  const stt = String(settings.shared?.stt ?? settings.stt ?? '');
  const fixtures = {};
  for (const app of o.apps)
    fixtures[app] = await d.ensureFixture(top, app, {
      dataDir: o.dataDir,
      ref: o.ref,
      run: d.run,
      rebuild: false,
    });

  // processes of an earlier run stay recorded until they are kept, replaced or stopped
  const pids = Object.fromEntries(
    Object.entries(prev.data.pids ?? {}).filter(([, p]) => Number.isInteger(p)),
  );
  const logs = {};
  const { db: _db, bucket: _bucket, storage: _storage, legacy: _legacy, ...keep } = prev.data;
  const legacy = legacyOf(prev.data);
  if (legacy) {
    const left = [
      legacy.db != null && `database ${legacy.db}`,
      legacy.bucket != null && `bucket ${legacy.bucket}`,
    ].filter(Boolean);
    d.err(
      `stack: left from nrvo-dev 4.0: ${left.join(', ') || 'settings'} in the main stack's containers; see issue #618 (kept under \`legacy\` in ${file}; this version never touches them)\n`,
    );
  }
  const record = (stack) =>
    writeSettings(
      file,
      {
        ...keep,
        ...(legacy ? { legacy } : {}),
        stack,
        apps: o.apps,
        project,
        dbs: pick(names.dbs, o.apps),
        buckets: pick(names.buckets, o.apps),
        ports,
        pids,
        fixture_key: Object.fromEntries(o.apps.map((a) => [a, fixtures[a].key])),
        test_db: testDb,
        stack_started: new Date().toISOString(),
      },
      prev.body,
    );
  // recorded before any container is created, so `stack down` can always clean up
  record('creating');

  // containers: create the project, or repair it (start stopped containers, recreate missing ones)
  const s3 = d.s3For(s3Endpoint(ports.s3));
  let existed = true; // until known: a failure then keeps the volumes
  try {
    await ensureImage(d.run, { mainRoot: root, log });
    const found = [
      ...(await projectContainers(d.run, project)),
      ...(await projectVolumes(d.run, project)),
    ];
    assertLabelsOurs(found, name, top, root);
    existed = found.length > 0;
    await composeUp(
      d.run,
      project,
      stackVars({ name, path: top, repo: root, pg: ports.pg, s3: ports.s3 }),
      { log },
    );
    await waitForS3(s3, { timeoutMs: d.s3TimeoutMs });
  } catch (e) {
    if (e instanceof NotOursError) throw e;
    d.err(`stack up failed: the containers of ${project} did not start (${e.message})\n`);
    d.err(`--- docker compose logs ${project}\n${await composeLogs(d.run, project)}\n`);
    // a new project goes entirely; an existing one keeps its volumes (the lead's data)
    await composeDown(d.run, project, { volumes: !existed, log }).catch((x) =>
      d.err(`stack: compose down ${project}: ${x.message}\n`),
    );
    record('failed');
    d.err(
      `see ${log}; run stack up again once Docker works${existed ? ' (the data volumes are kept)' : ''}\n`,
    );
    return 5;
  }

  // databases, buckets and the test database: created when missing, kept when present
  const restored = [];
  try {
    const dbExists = async (db) =>
      (await psql(d.run, project, `select 1 from pg_database where datname = '${db}'`, {
        log,
      })) === '1';
    for (const app of o.apps) {
      const db = names.dbs[app];
      if (!(await dbExists(db))) {
        // restored under a temporary name, renamed once complete: the final name means complete
        const tmp = `${db}_restoring`;
        await pgExec(d.run, project, ['dropdb', '-U', PG.user, '--if-exists', tmp], { log });
        await pgExec(d.run, project, ['createdb', '-U', PG.user, tmp], { log });
        try {
          await pgExec(d.run, project, ['pg_restore', '-U', PG.user, '-d', tmp, '--no-owner'], {
            log,
            stdinFile: join(fixtures[app].dir, 'dump.pgc'),
          });
          await psql(d.run, project, `alter database ${tmp} rename to ${db}`, { log });
        } catch (e) {
          await pgExec(d.run, project, ['dropdb', '-U', PG.user, '--if-exists', tmp], {
            log,
          }).catch(() => {});
          throw e;
        }
        restored.push(db);
      }
      // complete once the marker is there (put after the last object); otherwise every object is
      // put again (an interrupted upload left the bucket part filled), then the marker
      const bucket = names.buckets[app];
      if (!(await s3.list(bucket, FIXTURE_MARKER)).includes(FIXTURE_MARKER)) {
        await s3.createBucket(bucket);
        const objects = join(fixtures[app].dir, 'objects');
        for (const f of filesUnder(objects))
          await s3.put(bucket, relative(objects, f).split(sep).join('/'), readFileSync(f));
        await s3.put(bucket, FIXTURE_MARKER, Buffer.from(String(fixtures[app].key)));
      }
    }
    if (!(await dbExists(testDb)))
      await pgExec(d.run, project, ['createdb', '-U', PG.user, testDb], { log });
  } catch (e) {
    record('failed');
    throw e;
  }

  // processes: a running one is kept, a dead one started again
  const base = {};
  for (const [k, v] of Object.entries(d.env)) if (!SCRUB.test(k)) base[k] = v;
  const wanted = o.apps.flatMap((a) => [`${a}-server`, `${a}-worker`, `${a}-web`]);
  const kept = [];
  try {
    // recorded processes of apps not asked for this time are stopped
    for (const [proc, p] of Object.entries(pids)) {
      if (wanted.includes(proc)) continue;
      if (running(d, p)) {
        assertGroupOurs(d, p, wt);
        await d.killTree(p);
      }
      delete pids[proc];
    }
    const start = async (proc, args, cwd, env) => {
      const plog = join(logDir, `${proc}.log`);
      logs[proc] = plog;
      const p = pids[proc];
      if (p !== undefined) {
        if (d.isAlive(p) && pathInCommand(d.cmdlineOf(p), top)) {
          kept.push(proc);
          return;
        }
        // leader gone but part of its group alive (a half-dead --watch): replaced
        if (!d.isAlive(p) && d.groupMembers(p).length > 0) {
          assertGroupOurs(d, p, wt);
          await d.killTree(p);
        }
        delete pids[proc];
      }
      writeFileSync(plog, '');
      pids[proc] = d.spawnDetached(process.execPath, args, { cwd, env, log: plog });
    };
    for (const app of o.apps) {
      const a = APPS[app];
      const api = ports[a.api];
      const web = ports[a.webPort];
      const env = {
        ...base,
        ...a.env({ api, web, db: names.dbs[app], pg: ports.pg, stt }),
        S3_ENDPOINT: s3Endpoint(ports.s3),
        S3_BUCKET: names.buckets[app],
        S3_ACCESS_KEY_ID: S3.key,
        S3_SECRET_ACCESS_KEY: S3.secret,
        S3_REGION: S3.region,
        S3_FORCE_PATH_STYLE: '1',
      };
      const server = join(top, a.server);
      // node directly (not npm run): the absolute script path puts the worktree in the command
      // line, which assertOurs checks before `down` kills anything
      await start(`${app}-server`, ['--watch', join(server, a.main)], server, env);
      await start(`${app}-worker`, ['--watch', join(server, a.worker)], server, env);
      await start(
        `${app}-web`,
        [join(top, 'node_modules/vite/bin/vite.js'), '--port', String(web), '--strictPort'],
        join(top, a.web),
        { ...base, [a.apiUrlVar]: `http://localhost:${api}` },
      );
    }
  } finally {
    record('starting');
  }

  // health
  const pending = new Set(
    o.apps.flatMap((app) => [
      `http://localhost:${ports[APPS[app].api]}/api/capabilities`,
      `http://localhost:${ports[APPS[app].webPort]}/`,
    ]),
  );
  const deadline = Date.now() + d.healthTimeoutMs;
  let dead = [];
  while (pending.size && Date.now() < deadline) {
    dead = Object.entries(pids).filter(([, p]) => !d.isAlive(p));
    if (dead.length) break;
    for (const url of [...pending]) if (await d.health(url)) pending.delete(url);
    if (pending.size) await new Promise((r) => setTimeout(r, Math.min(500, d.healthTimeoutMs)));
  }
  if (pending.size) {
    const why = dead.length
      ? `exited: ${dead.map(([k]) => k).join(', ')}`
      : `no answer within ${Math.round(d.healthTimeoutMs / 1000)} s from ${[...pending].join(', ')}`;
    d.err(`stack up failed (${why})\n`);
    for (const l of Object.values(logs)) d.err(`--- ${l}\n${tail(l)}\n`);
    d.err(`--- docker compose logs ${project}\n${await composeLogs(d.run, project)}\n`);
    for (const p of Object.values(pids)) if (running(d, p)) await d.killTree(p);
    for (const k of Object.keys(pids)) delete pids[k];
    record('failed');
    d.err(
      `processes stopped; the containers of ${project} are kept: run stack down to remove them\n`,
    );
    return 5;
  }
  record('up');
  const containers = byService(await projectContainers(d.run, project));
  print(o, d, summary(readSettings(file).data, top, name, { fixtures, containers, logDir }), {
    kept,
    restored,
  });
  return 0;
}

function urlsOf(data) {
  const urls = {};
  for (const app of data.apps ?? [])
    if (APPS[app] && data.ports)
      urls[app] = {
        web: `http://localhost:${data.ports[APPS[app].webPort]}`,
        api: `http://localhost:${data.ports[APPS[app].api]}`,
      };
  return urls;
}

function summary(data, top, name, { fixtures, containers, logDir } = {}) {
  const apps = data.apps ?? [];
  const pg = data.ports?.pg ?? null;
  const fixture = {};
  for (const app of apps) {
    const fx = fixtures?.[app];
    fixture[app] = {
      key: fx?.key ?? data.fixture_key?.[app] ?? null,
      answers: fx ? join(fx.dir, 'answers.json') : null,
      repo_answers: join(top, APPS[app].server, 'scripts', 'fixture-answers.json'),
    };
  }
  return {
    worktree: name,
    path: top,
    stack: data.stack,
    apps,
    project: data.project ?? null,
    containers: containers ?? { postgres: null, s3: null },
    postgres: { port: pg, user: PG.user, password: PG.password },
    s3: { endpoint: data.ports ? s3Endpoint(data.ports.s3) : null, key: S3.key, secret: S3.secret },
    databases: pick(data.dbs, apps),
    buckets: pick(data.buckets, apps),
    ports: data.ports,
    pids: data.pids,
    urls: urlsOf(data),
    fixture,
    test_db: data.test_db ? { name: data.test_db } : null,
    test_database_url: data.test_db && pg ? pgUrl(pg, data.test_db) : null,
    sign_in: SIGN_IN,
    logs: logDir ?? join(top, '.claude', 'nrvo-dev', 'logs'),
  };
}

function print(o, d, s, { kept = [], restored = [] } = {}) {
  if (o.json) return d.out(`${JSON.stringify(s, null, 2)}\n`);
  const states = Object.entries(s.containers)
    .map(([k, c]) => `${k} ${c?.state ?? 'missing'}`)
    .join(', ');
  const lines = [
    `stack ${s.stack} for ${s.worktree}: project ${s.project} (pg 127.0.0.1:${s.postgres.port}, s3 ${s.s3.endpoint}; ${states})`,
  ];
  for (const app of s.apps)
    lines.push(
      `  ${app}: web ${s.urls[app].web}  api ${s.urls[app].api}  database ${s.databases[app]}  bucket ${s.buckets[app]}  fixture ${s.fixture[app].key}`,
    );
  if (restored.length) lines.push(`  restored from the fixture: ${restored.join(', ')}`);
  if (kept.length) lines.push(`  kept running: ${kept.join(', ')}`);
  lines.push(
    `  test database: ${s.test_database_url}`,
    `  sign in: ${s.sign_in}`,
    `  logs: ${s.logs}`,
  );
  d.out(`${lines.join('\n')}\n`);
}

async function down(o, here, d) {
  if (!here.isWorktree)
    throw new Exit(4, 'stack down runs inside a worktree, not the main checkout');
  const { root, top, name } = here;
  const file = worktreeSettingsPath(top);
  const s = readSettings(file);
  const data = s?.data ?? {};
  const recorded = pidsOf(data);
  const wt = { name, path: top, pids: recorded };
  // every check first: any mismatch refuses with nothing changed
  const apps = data.apps ?? [];
  for (const app of apps) if (!APPS[app]) throw new NotOursError(`unknown app in settings: ${app}`);
  let project = data.project ?? null;
  if (project != null) {
    assertOurs('project', project, wt);
    await projectOurs(d, project, name, top, root);
  } else {
    // nothing recorded (settings lost, or a stack of the previous version): this worktree's own
    // project still goes when it exists and every container and volume is labelled ours
    const derived = projectName(name, top);
    let items = [];
    try {
      items = [
        ...(await projectContainers(d.run, derived)),
        ...(await projectVolumes(d.run, derived)),
      ];
    } catch (e) {
      d.err(`stack: could not look for ${derived} (${e.message})\n`);
    }
    if (items.length) {
      assertLabelsOurs(items, name, top, root);
      project = derived;
    }
  }
  // nothing to stop or remove: the settings stay as they are (a lead's file without a stack must
  // not start to look finished to prune)
  if (project == null && data.db == null && !recorded.length) {
    await d.freeBlock(root, name);
    if (o.json) d.out(`${JSON.stringify({ worktree: name, stack: 'down' })}\n`);
    else d.out(`no stack recorded for ${name}\n`);
    return 0;
  }
  const live = recorded.filter((p) => running(d, p));
  for (const p of live) assertGroupOurs(d, p, wt);

  // settings with `db` and no `project`: a stack of the previous plugin version, whose data is in
  // the user's containers; this version never touches them
  const previous = data.project == null && data.db != null;
  if (previous)
    d.err(
      `stack: ${name}'s stack was started by the previous nrvo-dev version (database ${data.db} in the user's containers): stopping its processes and freeing its ports only; nothing in the user's containers was touched (remove its leftovers there by hand)\n`,
    );
  for (const p of live) await d.killTree(p);
  const body = s?.body ?? '';
  if (s) writeSettings(file, { ...data, pids: {} }, body);
  if (project != null) await composeDown(d.run, project);
  await d.freeBlock(root, name);
  if (s) writeSettings(file, { ...data, stack: 'down', pids: {} }, body);
  const result = { worktree: name, stack: 'down', killed: live, project };
  if (o.json) d.out(`${JSON.stringify(result)}\n`);
  else
    d.out(
      `stack down for ${name}: stopped ${live.length} processes, ${project != null ? `removed ${project} with its data` : previous ? 'no containers (previous version)' : 'no containers'}\n`,
    );
  return 0;
}

function gitWorktrees(root) {
  const out = execFileSync('git', ['-C', root, 'worktree', 'list', '--porcelain'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const list = [];
  for (const block of out.split('\n\n')) {
    const lines = block.split('\n');
    const path = lines.find((l) => l.startsWith('worktree '))?.slice(9);
    if (path) list.push({ path, locked: lines.some((l) => l.startsWith('locked')) });
  }
  return list;
}

function projectOf(name, path) {
  try {
    return projectName(name, path);
  } catch {
    return null;
  }
}

function stacks(root, d) {
  const allocations = readSettings(mainFile(root))?.data.allocations ?? {};
  const worktrees = gitWorktrees(root);
  return Object.entries(allocations).map(([name, base]) => {
    const path =
      worktrees.find((w) => basename(w.path) === name)?.path ??
      join(root, '.claude', 'worktrees', name);
    const folder = existsSync(path);
    const data = folder ? (readSettings(worktreeSettingsPath(path))?.data ?? {}) : {};
    const pids = pidsOf(data);
    const alive = pids.filter((p) => running(d, p)).length;
    const state = !folder
      ? 'orphan (worktree gone)'
      : alive === 0
        ? 'orphan (no process alive)'
        : `live (${alive}/${pids.length} processes)`;
    const urls = alive > 0 ? urlsOf(data) : {};
    return {
      name,
      base,
      path,
      folder,
      stack: data.stack ?? null,
      apps: data.apps ?? [],
      ports: portsOf(base),
      project: projectOf(name, path),
      databases: data.dbs ?? {},
      test_db: data.test_db ? { name: data.test_db } : null,
      urls,
      state,
    };
  });
}

async function status(o, here, d) {
  const list = stacks(here.root, d);
  let projects = [];
  let dockerError = null;
  try {
    projects = await labelledProjects(d.run);
  } catch (e) {
    dockerError = e.message;
  }
  for (const s of list) {
    const p = projects.find((x) => x.project === s.project && x.worktree === s.name);
    // the same shape as `up --json`: { postgres: { name, id, state } | null, s3: … }
    s.containers = dockerError ? null : byService(p?.containers ?? []);
  }
  const mainStack = {};
  for (const [app, url] of Object.entries(MAIN_STACK))
    mainStack[app] = { url, answers: await d.health(url) };
  if (o.json) {
    const out = { stacks: list, main: mainStack };
    if (dockerError) out.docker_error = dockerError;
    d.out(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  }
  const lines = list.length
    ? list.map((s) => {
        const c =
          s.containers === null
            ? 'unknown (docker unavailable)'
            : Object.values(s.containers)
                .filter(Boolean)
                .map((x) => `${x.name} ${x.state}`)
                .join(', ') || 'none';
        return `${s.name}  ports ${s.base}-${s.base + 5}  pg ${s.ports.pg} s3 ${s.ports.s3}  ${s.apps.join(',') || '-'}  ${s.state}  containers ${c}`;
      })
    : ['no worktree stacks allocated'];
  if (dockerError) lines.push(`docker: ${dockerError}`);
  lines.push(
    `main stack: ${Object.entries(mainStack)
      .map(([app, m]) => `${app} ${m.url} ${m.answers ? 'answers' : 'down'}`)
      .join(', ')}`,
  );
  d.out(`${lines.join('\n')}\n`);
  return 0;
}

const gitIn = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

// Clean and fully on origin/main: no uncommitted or untracked changes and no commit that
// origin/main lacks. Any doubt (no origin/main, git error) keeps the worktree.
function removable(path) {
  try {
    if (gitIn(path, 'status', '--porcelain') !== '') return false;
    return gitIn(path, 'rev-list', '--count', 'origin/main..HEAD') === '0';
  } catch {
    return false;
  }
}

const PRUNE_IDLE_MS = 10 * 60 * 1000;

async function prune(o, here, d) {
  const { root } = here;
  const list = stacks(root, d);
  const orphans = list.filter((s) => !s.folder).map((s) => s.name);
  const prefix = join(root, '.claude', 'worktrees') + sep;
  const worktrees = [];
  const kept = [];
  for (const w of gitWorktrees(root)) {
    const name = basename(w.path);
    if (!w.path.startsWith(prefix) || !name.startsWith('agent-')) continue;
    if (w.path === here.top || w.locked || !existsSync(w.path)) continue;
    // only worktrees whose settings file says they are finished (lead done or blocked, or their
    // stack stopped) and that have been idle for 10 minutes: a just-started lead or an isolated
    // agent has no settings file or a live status, and is never removed
    const file = worktreeSettingsPath(w.path);
    const settings = existsSync(file) ? readSettings(file) : null;
    const data = settings?.data ?? {};
    const finished = ['done', 'blocked'].includes(data.status) || data.stack === 'down';
    const idleMs = (d.now?.() ?? Date.now()) - statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (!settings || !finished || !(idleMs > PRUNE_IDLE_MS)) {
      kept.push(name);
      continue;
    }
    const live = pidsOf(data).filter((p) => running(d, p));
    if (live.length) continue;
    if (removable(w.path)) worktrees.push({ name, path: w.path });
    else kept.push(name);
  }
  // stacks whose processes all died but whose worktree still has work: left to `stack down` there
  const stale = list
    .filter((s) => s.folder && s.state.startsWith('orphan') && kept.includes(s.name))
    .map((s) => s.name);

  const warnings = [];
  const warn = (m) => warnings.push(m);
  // compose projects to remove: those of removable worktrees, this repo's stack projects whose
  // worktree folder is gone, and fixture builds whose builder is dead. A stack project is this
  // repo's when its nrvo.dev.repo label is this root and its path is under the worktree folder or
  // its worktree has a port block here; any other one whose folder is gone is only listed
  // (`foreign`), with the command to remove it by hand.
  let projects = [];
  try {
    projects = await labelledProjects(d.run);
  } catch (e) {
    warn(`docker: ${e.message} (no containers checked)`);
  }
  const allocations = readSettings(mainFile(root))?.data.allocations ?? {};
  const doomed = new Map(); // project -> reason
  const foreign = [];
  const stackProject = (p, name, path) => {
    try {
      assertOurs('project', p.project, { name, path });
      assertLabelsOurs([p], name, path, root);
      return true;
    } catch (e) {
      warn(`${p.project}: ${e.message}`);
      return false;
    }
  };
  const thisRepos = (p) =>
    p.repo === root &&
    typeof p.path === 'string' &&
    (p.path.startsWith(prefix) || Object.hasOwn(allocations, p.worktree ?? ''));
  for (const w of [...worktrees]) {
    const p = projects.find((x) => x.project === projectOf(w.name, w.path));
    if (!p) continue;
    if (stackProject(p, w.name, w.path)) doomed.set(p.project, 'worktree removed');
    else worktrees.splice(worktrees.indexOf(w), 1); // its project is not provably ours: keep both
  }
  for (const p of projects) {
    if (doomed.has(p.project)) continue;
    if (p.role === 'stack') {
      if (p.path && existsSync(p.path)) continue; // its worktree is there: `stack down` in it
      if (thisRepos(p) && p.worktree && stackProject(p, p.worktree, p.path)) {
        doomed.set(p.project, 'worktree gone');
        continue;
      }
      // the full form: a bare `docker compose -p` run from an app folder loads that app's compose file
      const command = `docker compose -p ${p.project} -f ${COMPOSE_FILE} --project-directory ${dirname(COMPOSE_FILE)} --env-file /dev/null down -v`;
      foreign.push({
        project: p.project,
        worktree: p.worktree,
        path: p.path,
        repo: p.repo,
        command,
      });
      const why =
        p.repo !== root
          ? `labelled for ${p.repo ? `repo ${p.repo}` : 'no repo'}, not ${root}`
          : `${p.path ?? '-'} is not under ${prefix} and ${p.worktree ?? '-'} has no port block here`;
      warn(`${p.project}: not removed (${why}); if it is yours, remove it with: ${command}`);
    } else if (FIXTURE_PROJECT.test(p.project) && p.fixture_build && !(p.pid && d.isAlive(p.pid)))
      doomed.set(p.project, 'fixture build ended');
  }

  if (o.yes) {
    for (const project of doomed.keys())
      await composeDown(d.run, project).catch((e) => warn(`compose down ${project}: ${e.message}`));
    for (const name of orphans) await d.freeBlock(root, name);
    for (const w of worktrees) {
      await d.freeBlock(root, w.name);
      try {
        gitIn(root, 'worktree', 'remove', w.path);
      } catch (e) {
        warn(`worktree remove ${w.path}: ${e.stderr?.toString().trim() || e.message}`);
      }
    }
  }
  const containers = [...doomed].map(([project, reason]) => ({ project, reason }));
  const result = {
    removed: o.yes,
    orphans,
    worktrees: worktrees.map((w) => w.name),
    containers,
    foreign,
    stale,
    warnings,
  };
  if (o.json) d.out(`${JSON.stringify(result, null, 2)}\n`);
  else {
    const verb = o.yes ? 'removed' : 'would remove';
    const lines = [
      `orphan stacks (${verb}): ${orphans.join(', ') || 'none'}`,
      `clean worktrees (${verb}): ${result.worktrees.join(', ') || 'none'}`,
      `compose projects (${verb}, with their data): ${containers.map((c) => `${c.project} (${c.reason})`).join(', ') || 'none'}`,
    ];
    if (foreign.length)
      lines.push(
        `compose projects left alone (not provably this repo's; see the warnings): ${foreign.map((f) => f.project).join(', ')}`,
      );
    if (stale.length)
      lines.push(`dead stacks kept (worktree has work; run stack down there): ${stale.join(', ')}`);
    if (!o.yes && (orphans.length || worktrees.length || containers.length))
      lines.push('run with --yes to remove them');
    for (const w of warnings) lines.push(`warning: ${w}`);
    d.out(`${lines.join('\n')}\n`);
  }
  return 0;
}

async function fixture(o, here, d) {
  await requireDocker(d);
  const out = {};
  for (const app of o.apps) {
    const fx = await d.ensureFixture(here.top, app, {
      dataDir: o.dataDir,
      ref: o.ref,
      run: d.run,
      rebuild: o.rebuild,
    });
    out[app] = { key: fx.key, dir: fx.dir, answers: join(fx.dir, 'answers.json') };
  }
  if (o.json) d.out(`${JSON.stringify(out, null, 2)}\n`);
  else
    d.out(
      `${Object.entries(out)
        .map(([app, f]) => `${app}: ${f.key} ${f.dir}`)
        .join('\n')}\n`,
    );
  return 0;
}

const invoked = process.argv[1] && realpathSync(process.argv[1]);
if (invoked && pathToFileURL(invoked).href === import.meta.url)
  process.exit(await main(process.argv.slice(2)));
