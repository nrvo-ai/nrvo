// Test helpers: a fake `run` that models the docker commands lib/containers.mjs
// issues (compose projects, their containers, volumes and databases), a fake S3 client, and a
// check that no recorded command names one of the user's containers or ports.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { COMPOSE_FILE } from './containers.mjs';

export const USER_CONTAINERS = [
  'autologger-postgres-1',
  'study-postgres-1',
  'autologger-s3-1',
  'study-s3-1',
];
export const USER_PORTS = [54329, 54339, 9000, 9010];

// For the Docker integration tests, read only: each user container's state and start time
// (`absent` when it does not exist), compared before and after a run.
export const userContainerStates = () =>
  Object.fromEntries(
    USER_CONTAINERS.map((c) => {
      try {
        const s = execFileSync(
          'docker',
          ['inspect', '-f', '{{.State.Status}} {{.State.StartedAt}}', c],
          {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
          },
        );
        return [c, s.trim()];
      } catch {
        return [c, 'absent'];
      }
    }),
  );

// True when `args` has `flag` immediately followed by `value`.
const hasPair = (args, flag, value) => args.some((a, i) => a === flag && args[i + 1] === value);

// Every command: never `docker exec`, no argument (or our env variable) naming a user container,
// a user compose project or a user port; every `docker compose` runs the plugin's compose file
// with `--env-file /dev/null` (never a repo compose file or .env).
export function assertNoUserContainers(calls) {
  for (const c of calls) {
    const line = `${c.cmd} ${c.args.join(' ')}`;
    if (c.cmd === 'docker') {
      assert.notEqual(c.args[0], 'exec', `docker exec: ${line}`);
      if (c.args[0] === 'compose') {
        assert.match(c.args[2], /^nrvo-(wt-|fixture-build-)/, `compose project: ${line}`);
        assert.ok(
          hasPair(c.args, '-f', COMPOSE_FILE),
          `compose without -f ${COMPOSE_FILE}: ${line}`,
        );
        assert.ok(
          hasPair(c.args, '--env-file', '/dev/null'),
          `compose without --env-file /dev/null: ${line}`,
        );
      }
    }
    const env = Object.entries(c.opts?.env ?? {})
      .filter(([k]) => /^(NRVO_|DATABASE_URL|STUDY_DATABASE_URL|S3_)/.test(k))
      .map(([, v]) => v);
    for (const a of [...c.args.map(String), ...env]) {
      for (const u of USER_CONTAINERS) assert.ok(!a.includes(u), `${u} named: ${line}`);
      for (const p of USER_PORTS)
        assert.ok(!new RegExp(`(^|\\D)${p}(\\D|$)`).test(a), `port ${p} named: ${line}`);
    }
  }
}

const labelOf = (s) => {
  const i = (s ?? '').indexOf('=');
  return i < 0 ? [null, null] : [s.slice(0, i), s.slice(i + 1)];
};

const FIELDS = {
  'com.docker.compose.project': 'project',
  'com.docker.compose.service': 'service',
  'nrvo.dev.role': 'role',
  'nrvo.dev.worktree': 'worktree',
  'nrvo.dev.path': 'path',
  'nrvo.dev.repo': 'repo',
  'nrvo.dev.fixture-build': 'fixture_build',
  'nrvo.dev.pid': 'pid',
};

function matches(x, filter) {
  const spec = filter.replace(/^label=/, '');
  const i = spec.indexOf('=');
  const field = FIELDS[i < 0 ? spec : spec.slice(0, i)];
  if (!field) return false;
  return i < 0 ? Boolean(x[field]) : x[field] === spec.slice(i + 1);
}

// state: { containers: [{ id, name, state, service, project, role, worktree, path, fixture_build,
// pid }], volumes: [{ name, …same labels }], dbs: { <project>: Set } }. `fail(cmd, args)` may
// return an Error to throw.
export function fakeDocker({ containers = [], volumes = [], dbs = {}, fail } = {}) {
  const state = {
    containers: containers.map((c) => ({ ...c })),
    volumes: volumes.map((v) => ({ ...v })),
    dbs: Object.fromEntries(Object.entries(dbs).map(([p, l]) => [p, new Set(l)])),
    ports: {},
  };
  const calls = [];
  let id = 0;
  const dbsOf = (p) => {
    state.dbs[p] ??= new Set(['postgres']);
    return state.dbs[p];
  };
  const run = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts });
    const err = fail?.(cmd, args, opts);
    if (err) throw err;
    if (opts.stdoutFile) writeFileSync(opts.stdoutFile, 'stub');
    if (cmd !== 'docker') return { stdout: '' };
    const lines = (xs) => ({ stdout: xs.map((x) => `${JSON.stringify(x)}\n`).join('') });
    if (args[0] === 'ps')
      return lines(state.containers.filter((c) => matches(c, args[args.indexOf('--filter') + 1])));
    if (args[0] === 'volume')
      return lines(state.volumes.filter((v) => matches(v, args[args.indexOf('--filter') + 1])));
    if (args[0] !== 'compose') return { stdout: '' };
    const project = args[2];
    const rest = args.slice(args.indexOf('/dev/null') + 1);
    const [sub] = rest;
    if (sub === 'up') {
      const env = opts.env ?? {};
      const labels = { project, role: env.NRVO_ROLE };
      for (const l of [env.NRVO_OWNER_LABEL, env.NRVO_DETAIL_LABEL, env.NRVO_REPO_LABEL]) {
        const [k, v] = labelOf(l);
        if (FIELDS[k]) labels[FIELDS[k]] = v;
      }
      state.ports[project] = {
        postgres: Number(env.NRVO_PG_PORT) || 32768,
        s3: Number(env.NRVO_S3_PORT) || 32769,
      };
      for (const service of ['postgres', 's3']) {
        const c = state.containers.find((x) => x.project === project && x.service === service);
        if (c) c.state = 'running';
        else
          state.containers.push({
            id: `c${++id}`,
            name: `${project}-${service}-1`,
            state: 'running',
            service,
            ...labels,
          });
      }
      for (const v of ['pgdata', 's3data'])
        if (!state.volumes.some((x) => x.name === `${project}_${v}`))
          state.volumes.push({ name: `${project}_${v}`, ...labels });
      dbsOf(project);
      return { stdout: '' };
    }
    if (sub === 'down') {
      state.containers = state.containers.filter((c) => c.project !== project);
      if (rest.includes('-v')) {
        state.volumes = state.volumes.filter((v) => v.project !== project);
        delete state.dbs[project];
      }
      return { stdout: '' };
    }
    if (sub === 'port') {
      const port = state.ports[project]?.[rest[1]];
      return { stdout: port ? `127.0.0.1:${port}\n` : '' };
    }
    if (sub === 'logs') return { stdout: `fake logs of ${project}\n` };
    if (sub === 'exec') {
      const [tool, ...a] = rest.slice(3); // exec -T postgres <tool> …
      const set = dbsOf(project);
      if (tool === 'createdb') set.add(a.at(-1));
      if (tool === 'dropdb') set.delete(a.at(-1));
      if (tool === 'psql') {
        const sql = a.at(-1);
        const exists = /datname = '([^']+)'/.exec(sql);
        if (exists) return { stdout: set.has(exists[1]) ? '1\n' : '' };
        const rename = /alter database (\S+) rename to (\S+)/.exec(sql);
        if (rename) {
          set.delete(rename[1]);
          set.add(rename[2]);
        }
      }
      return { stdout: '' };
    }
    return { stdout: '' };
  };
  const compose = (sub) =>
    calls.filter(
      (c) =>
        c.cmd === 'docker' &&
        c.args[0] === 'compose' &&
        c.args[c.args.indexOf('/dev/null') + 1] === sub,
    );
  const exec = (tool) => compose('exec').filter((c) => c.args.includes(tool));
  return { run, calls, state, compose, exec };
}

// A container of a stack project, as `docker ps` reports it to containers.mjs (`repo`: its
// nrvo.dev.repo label, the main checkout's root).
export const stackContainer = (project, service, { worktree, path, repo, state = 'running' }) => ({
  id: `${project}-${service}`,
  name: `${project}-${service}-1`,
  state,
  service,
  project,
  role: 'stack',
  worktree,
  path,
  repo,
});

export function fakeS3({ buckets = {} } = {}) {
  const store = new Map(Object.entries(buckets).map(([b, o]) => [b, new Map(Object.entries(o))]));
  const ops = [];
  return {
    store,
    ops,
    reachable: async () => true,
    exists: async (b) => store.has(b),
    createBucket: async (b) => {
      ops.push(['create', b]);
      if (!store.has(b)) store.set(b, new Map());
    },
    put: async (b, k, body) => {
      ops.push(['put', b, k]);
      store.get(b).set(k, body);
    },
    list: async (b) => [...(store.get(b)?.keys() ?? [])],
    get: async (b, k) => store.get(b).get(k),
    deleteBucket: async (b) => {
      ops.push(['delete', b]);
      store.delete(b);
    },
  };
}
