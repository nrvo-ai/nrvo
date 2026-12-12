// Every Docker call of the worktree stacks and the fixture builds. The only targets are compose
// projects of ours, `nrvo-wt-<name>-<hash>` (a worktree's stack; callers check it with
// assertOurs('project', …) first) and `nrvo-fixture-build-<app>` (a throwaway fixture build), run
// from the plugin's own compose file (stack.compose.yaml). No function here takes a container
// name, and nothing runs `docker exec`: a command inside a container goes through
// `docker compose -p <project> exec`. The other calls are reads (`docker ps`, `docker volume ls`
// filtered by our labels) and `docker image inspect` / `docker build` of the Postgres image.
//
// Every function takes `run` (fixture.mjs's defaultRun or a test stub): run(cmd, args, opts).

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const COMPOSE_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'stack.compose.yaml',
);
export const PG_IMAGE = 'nrvo-postgres:17-pgvector';
export const PG = { user: 'nrvo', password: 'nrvo' };
export const S3 = { key: 'nrvo', secret: 'nrvo-secret', region: 'us-east-1' };

const PROJECT = /^nrvo-(wt-[a-z0-9][a-z0-9_-]*|fixture-build-(autologger|study))$/;
export const FIXTURE_PROJECT = /^nrvo-fixture-build-(autologger|study)$/;

function assertProject(project) {
  if (typeof project !== 'string' || !PROJECT.test(project))
    throw new Error(`refusing to touch compose project ${project}`);
  return project;
}

// The environment of a compose command: the caller's, without COMPOSE_* (a user's
// COMPOSE_FILE or COMPOSE_PROJECT_NAME must never redirect us), plus our variables.
export function composeEnv(vars = {}, base = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (!/^(COMPOSE_|NRVO_)/.test(k)) env[k] = v;
  for (const [k, v] of Object.entries(vars)) env[k] = v == null ? '' : String(v);
  return env;
}

// Labels and ports of a worktree stack's project (`repo`: the main checkout's root).
export function stackVars({ name, path, repo, pg, s3 }) {
  return {
    NRVO_ROLE: 'stack',
    NRVO_OWNER_LABEL: `nrvo.dev.worktree=${name}`,
    NRVO_DETAIL_LABEL: `nrvo.dev.path=${path}`,
    NRVO_REPO_LABEL: `nrvo.dev.repo=${repo}`,
    NRVO_PG_PORT: pg,
    NRVO_S3_PORT: s3,
  };
}

// Labels of a fixture build's project; ephemeral ports.
export function fixtureVars({ app, pid = process.pid }) {
  return {
    NRVO_ROLE: 'fixture-build',
    NRVO_OWNER_LABEL: `nrvo.dev.fixture-build=${app}`,
    NRVO_DETAIL_LABEL: `nrvo.dev.pid=${pid}`,
    NRVO_REPO_LABEL: '',
    NRVO_PG_PORT: '',
    NRVO_S3_PORT: '',
  };
}

const compose = (project, ...args) => [
  'compose',
  '-p',
  assertProject(project),
  '-f',
  COMPOSE_FILE,
  '--project-directory',
  dirname(COMPOSE_FILE),
  '--env-file',
  '/dev/null',
  ...args,
];

// One `docker info`: throws `Docker is not running: <first line of the error>` (with
// e.dockerDown set) when the daemon does not answer, before anything starts a long build.
export async function dockerReady(run, opts = {}) {
  try {
    await run('docker', ['info', '--format', '{{.ServerVersion}}'], { ...opts, timeoutMs: 30_000 });
  } catch (e) {
    const first =
      String(e.message ?? e)
        .split('\n')
        .find((l) => l.trim()) ?? '';
    const err = new Error(`Docker is not running: ${first.trim()}`);
    err.dockerDown = true;
    throw err;
  }
}

// Builds nrvo-postgres:17-pgvector from <mainRoot>/deploy/postgres when it is missing.
export async function ensureImage(run, { mainRoot, log } = {}) {
  try {
    await run('docker', ['image', 'inspect', '--format', '{{.Id}}', PG_IMAGE], { log });
    return false;
  } catch {}
  const context = join(mainRoot ?? '', 'deploy', 'postgres');
  if (!mainRoot || !existsSync(join(context, 'Dockerfile')))
    throw new Error(`${PG_IMAGE} is missing and ${context}/Dockerfile is not there to build it`);
  await run('docker', ['build', '-t', PG_IMAGE, context], { log, timeoutMs: 30 * 60 * 1000 });
  return true;
}

// Creates the project, or repairs an existing one (starts stopped containers, recreates missing
// ones; the named volumes and their data stay). Waits for Postgres to be healthy.
export async function composeUp(run, project, vars, opts = {}) {
  await run(
    'docker',
    compose(project, 'up', '-d', '--wait', '--wait-timeout', String(opts.waitSec ?? 180)),
    { ...opts, env: composeEnv(vars, opts.env) },
  );
}

// Removes the project's containers and network, and (volumes: true, the default) its volumes.
export async function composeDown(run, project, { volumes = true, ...opts } = {}) {
  await run(
    'docker',
    compose(project, 'down', ...(volumes ? ['-v'] : []), '--remove-orphans', '--timeout', '5'),
    { ...opts, env: composeEnv({}, opts.env) },
  );
}

// Runs a command in the project's postgres service (`exec -T`: stdin and stdout are plain pipes,
// so pg_restore reads opts.stdinFile and pg_dump writes opts.stdoutFile).
export async function pgExec(run, project, args, opts = {}) {
  return run('docker', compose(project, 'exec', '-T', 'postgres', ...args), {
    ...opts,
    env: composeEnv({}, opts.env),
  });
}

// psql -tAc as the stack's superuser; resolves the trimmed output.
export async function psql(run, project, sql, { db = 'postgres', ...opts } = {}) {
  const { stdout } = await pgExec(
    run,
    project,
    ['psql', '-U', PG.user, '-d', db, '-v', 'ON_ERROR_STOP=1', '-tAc', sql],
    opts,
  );
  return stdout.trim();
}

// The host port a service's container port is published on.
export async function composePort(run, project, service, port, opts = {}) {
  const { stdout } = await run('docker', compose(project, 'port', service, String(port)), {
    ...opts,
    env: composeEnv({}, opts.env),
  });
  const m = /:(\d+)\s*$/.exec(stdout.trim().split('\n')[0] ?? '');
  if (!m) throw new Error(`no published port for ${project} ${service}:${port}`);
  return Number(m[1]);
}

export async function composeLogs(run, project, tail = 40, opts = {}) {
  try {
    const { stdout } = await run(
      'docker',
      compose(project, 'logs', '--no-color', '--tail', String(tail)),
      { ...opts, env: composeEnv({}, opts.env) },
    );
    return stdout;
  } catch (e) {
    return `(no container logs: ${e.message})`;
  }
}

const LABELS = {
  project: 'com.docker.compose.project',
  service: 'com.docker.compose.service',
  role: 'nrvo.dev.role',
  worktree: 'nrvo.dev.worktree',
  path: 'nrvo.dev.path',
  repo: 'nrvo.dev.repo',
  fixture_build: 'nrvo.dev.fixture-build',
  pid: 'nrvo.dev.pid',
};
const labelFields = Object.entries(LABELS)
  .map(([k, l]) => `"${k}":{{json (.Label "${l}")}}`)
  .join(',');
const PS_FORMAT = `{"id":{{json .ID}},"name":{{json .Names}},"state":{{json .State}},${labelFields}}`;
const VOLUME_FORMAT = `{"name":{{json .Name}},${labelFields}}`;

const jsonLines = (stdout) =>
  stdout
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));

async function containersWhere(run, filter) {
  const { stdout } = await run('docker', [
    'ps',
    '-a',
    '--filter',
    `label=${filter}`,
    '--format',
    PS_FORMAT,
  ]);
  return jsonLines(stdout);
}

async function volumesWhere(run, filter) {
  const { stdout } = await run('docker', [
    'volume',
    'ls',
    '--filter',
    `label=${filter}`,
    '--format',
    VOLUME_FORMAT,
  ]);
  return jsonLines(stdout);
}

// The project's containers: [{ id, name, state, service, worktree, path, … labels }].
export async function projectContainers(run, project) {
  return containersWhere(run, `${LABELS.project}=${assertProject(project)}`);
}

export async function projectVolumes(run, project) {
  return volumesWhere(run, `${LABELS.project}=${assertProject(project)}`);
}

// Every project with our labels (worktree stacks and fixture builds), from its containers and
// volumes: [{ project, role, worktree, path, fixture_build, pid, containers, volumes }].
export async function labelledProjects(run) {
  const byProject = new Map();
  const entry = (x) => {
    if (!x.project) return null;
    if (!byProject.has(x.project))
      byProject.set(x.project, {
        project: x.project,
        role: x.role,
        worktree: x.worktree || null,
        path: x.path || null,
        repo: x.repo || null,
        fixture_build: x.fixture_build || null,
        pid: x.pid ? Number(x.pid) : null,
        containers: [],
        volumes: [],
      });
    return byProject.get(x.project);
  };
  for (const c of await containersWhere(run, LABELS.role))
    entry(c)?.containers.push({ name: c.name, id: c.id, state: c.state, service: c.service });
  for (const v of await volumesWhere(run, LABELS.role)) entry(v)?.volumes.push(v.name);
  return [...byProject.values()];
}

// { postgres: { name, id, state } | null, s3: … } from projectContainers' list.
export function byService(containers) {
  const pick = (s) => {
    const c = containers.find((x) => x.service === s);
    return c ? { name: c.name, id: c.id, state: c.state } : null;
  };
  return { postgres: pick('postgres'), s3: pick('s3') };
}

// S3 is ready once an object can be written and read back (a probe in the bucket `nrvo-ready`,
// inside our own S3): SeaweedFS answers ListBuckets seconds before it serves objects, and after a
// restart reading an existing object fails for about 30 s.
export async function waitForS3(s3, { timeoutMs = 120_000, pollMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = 'no answer';
  for (;;) {
    try {
      if (await s3.reachable()) {
        await s3.createBucket('nrvo-ready');
        await s3.put('nrvo-ready', 'probe', Buffer.from('ok'));
        if ((await s3.get('nrvo-ready', 'probe')).toString() === 'ok') return;
      }
    } catch (e) {
      last = e.message;
    }
    if (Date.now() > deadline)
      throw new Error(`S3 was not ready within ${timeoutMs / 1000} s (${last})`);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
