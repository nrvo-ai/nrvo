// Builds each app's fixture (the seeded database dump and bucket objects) once into the plugin
// data folder; worktree stacks restore the dump into their own Postgres on each `stack up`.
//
//   <dataDir>/build/<app>              git worktree the fixture CLI runs in (removed after a build)
//   <dataDir>/fixture/<app>/<key>/     dump.pgc, objects/, answers.json, meta.json, build.log, done
//
// A build runs in a throwaway compose project, `nrvo-fixture-build-<app>` (Postgres and S3 on
// ephemeral localhost ports, labelled nrvo.dev.fixture-build / nrvo.dev.pid), which is removed
// with its volumes when the build ends, failed or not. It never touches the user's containers.
// Every external command runs through `run` (execFile, argument arrays, no shell); tests inject a
// stub. Inside the build project only the database `nrvo_fixture_build_<key>` and the bucket
// `nrvo-fixture-<key>` are created (the fixture CLI refuses other targets).

import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import {
  composeDown,
  composePort,
  composeUp,
  dockerReady,
  ensureImage,
  FIXTURE_PROJECT,
  fixtureVars,
  PG,
  pgExec,
  projectContainers,
  S3,
  waitForS3,
} from './containers.mjs';
import { makeS3 } from './s3.mjs';
import { mainSettings, repoRootOf, dataDir as resolveDataDir } from './settings.mjs';

export const APPS = {
  autologger: {
    workspace: '@autologger/server',
    scripts: 'apps/autologger/server/scripts',
    migrations: ['apps/autologger/server/drizzle'],
    dbEnv: 'DATABASE_URL',
  },
  study: {
    workspace: '@nrvo/study-server',
    scripts: 'apps/study/server/scripts',
    migrations: ['apps/study/server/drizzle', 'packages/documents/drizzle'],
    dbEnv: 'STUDY_DATABASE_URL',
  },
};

export function assertRef(ref) {
  if (typeof ref !== 'string' || ref === '' || ref.startsWith('-'))
    throw new Error(`bad git ref: ${ref}`);
  return ref;
}

const git = (cwd, args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// sha256 (16 hex) over the app's fixture scripts and migration folders at `ref` (git ls-tree -r:
// mode, blob and path of every file), so the key moves when the seed or the schema does.
export function fixtureKey(repoRoot, app, ref = 'origin/main') {
  assertRef(ref);
  const cfg = APPS[app];
  if (!cfg) throw new Error(`unknown app: ${app}`);
  const lines = [];
  const tree = (path) =>
    git(repoRoot, ['ls-tree', '-r', ref, '--', path]).split('\n').filter(Boolean);
  for (const l of tree(cfg.scripts)) {
    const file = l.split('\t')[1].slice(cfg.scripts.length + 1);
    if (file.startsWith('fixture')) lines.push(l);
  }
  for (const m of cfg.migrations) lines.push(...tree(m));
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex').slice(0, 16);
}

// Default command runner: execFile semantics through spawn, output to opts.log (appended),
// optional stdinFile / stdoutFile. Resolves { stdout } (empty when stdoutFile is set).
export function defaultRun(cmd, args, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 15 * 60 * 1000;
  return new Promise((resolvePromise, reject) => {
    const stdoutFd = opts.stdoutFile ? openSync(opts.stdoutFile, 'w') : null;
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: [opts.stdinFile ? 'pipe' : 'ignore', stdoutFd ?? 'pipe', 'pipe'],
    });
    // note: killing `docker compose exec` does not stop the process inside the container
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${cmd} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    if (opts.stdinFile) {
      const input = createReadStream(opts.stdinFile);
      input.on('error', (e) => {
        child.kill();
        reject(e);
      });
      // an early-exiting reader (a failing exec) closes the pipe: EPIPE is its failure, not ours
      child.stdin.on('error', (e) => {
        input.destroy();
        reject(e);
      });
      input.pipe(child.stdin);
    }
    let stdout = '';
    let stderr = '';
    if (!stdoutFd) {
      child.stdout.on('data', (d) => {
        stdout += d;
        if (opts.log) appendFileSync(opts.log, d);
      });
    }
    child.stderr.on('data', (d) => {
      stderr = (stderr + d).slice(-2000);
      if (opts.log) appendFileSync(opts.log, d);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (stdoutFd !== null) closeSync(stdoutFd);
      if (code === 0) resolvePromise({ stdout });
      else
        reject(
          new Error(
            `${cmd} ${args.slice(0, 6).join(' ')} exited ${code}: ${stderr.trim().slice(-500)}`,
          ),
        );
    });
  });
}

const FIXTURE_DB = /^nrvo_fixture_build_[0-9a-f]+$/;
const FIXTURE_BUCKET = /^nrvo-fixture-[0-9a-f]+$/;
function assertDb(name) {
  if (!FIXTURE_DB.test(name)) throw new Error(`refusing to touch database ${name}`);
  return name;
}
function assertBucket(name) {
  if (!FIXTURE_BUCKET.test(name)) throw new Error(`refusing to touch bucket ${name}`);
  return name;
}

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

// Exclusive per-app lock: a directory holding an `owner` file with a unique token
// `<pid>:<random>`. A lock whose owner is dead (or whose owner file never appeared and the
// directory is older than STALE_MS) is removed under a second mutex, `<lock>.takeover`, after
// re-reading the owner: only the very lock we judged stale is removed, and ownership is never
// assumed after a removal (the acquire loop starts over). Release removes the lock only when the
// token is still ours.
const STALE_MS = 10_000;

export async function withLock(
  lockDir,
  fn,
  { waitMs = 30 * 60 * 1000, pollMs = 100, isAlive = pidAlive, onTakeover } = {},
) {
  const started = Date.now();
  const takeoverDir = `${lockDir}.takeover`;
  const token = `${process.pid}:${randomBytes(8).toString('hex')}`;
  const readOwner = () => {
    try {
      return readFileSync(join(lockDir, 'owner'), 'utf8').trim() || null;
    } catch {
      return null;
    }
  };
  const ageMs = (path) => {
    try {
      return Date.now() - statSync(path).mtimeMs;
    } catch {
      return null; // gone
    }
  };
  // 'live' | 'dead' | 'gone' for the lock as it is now
  const judge = (owner) => {
    if (owner) return isAlive(Number(owner.split(':')[0])) ? 'live' : 'dead';
    const age = ageMs(lockDir);
    if (age === null) return 'gone';
    return age > STALE_MS ? 'dead' : 'live';
  };
  const sleep = () => new Promise((r) => setTimeout(r, pollMs));

  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, 'owner'), token);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const owner = readOwner();
    const verdict = judge(owner);
    if (verdict === 'gone') continue;
    if (verdict === 'live') {
      if (Date.now() - started > waitMs) throw new Error(`timed out waiting for ${lockDir}`);
      await sleep();
      continue;
    }
    try {
      mkdirSync(takeoverDir);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if ((ageMs(takeoverDir) ?? 0) > STALE_MS)
        rmSync(takeoverDir, { recursive: true, force: true });
      else await sleep();
      continue;
    }
    try {
      onTakeover?.();
      // still the same stale lock?
      const now = readOwner();
      if (now === owner && judge(now) === 'dead') rmSync(lockDir, { recursive: true, force: true });
    } finally {
      rmSync(takeoverDir, { recursive: true, force: true });
    }
  }
  try {
    return await fn();
  } finally {
    if (readOwner() === token) rmSync(lockDir, { recursive: true, force: true });
  }
}

function lockSha(file) {
  return existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null;
}

function readMeta(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
  } catch {
    return null;
  }
}

// `repoRoot` is the checkout whose git refs (HEAD included) pick the fixture's commit; it may be a
// worktree. Settings (fixture_ref) and the Postgres image's Dockerfile always come from the main
// checkout. Builds when asked (`rebuild`), when the cache is incomplete, or when it was built
// without storage (`meta.storage !== true`, the previous plugin version without S3).
export async function ensureFixture(repoRoot, app, opts = {}) {
  const cfg = APPS[app];
  if (!cfg) throw new Error(`unknown app: ${app}`);
  const main = repoRootOf(repoRoot).root;
  const ref = assertRef(opts.ref ?? mainSettings(main).fixture_ref ?? 'origin/main');
  const run = opts.run ?? defaultRun;
  const data = resolve(resolveDataDir(opts.dataDir));
  const key = fixtureKey(repoRoot, app, ref);
  const dir = join(data, 'fixture', app, key);
  const log = join(dir, 'build.log');
  mkdirSync(dir, { recursive: true });

  await withLock(join(data, 'fixture', app, '.lock'), async () => {
    if (opts.rebuild) rmSync(join(dir, 'done'), { force: true });
    if (!existsSync(join(dir, 'done')) || readMeta(dir)?.storage !== true) await build();
  });
  return { key, dir };

  async function build() {
    const work = join(data, 'build', app);
    const project = `nrvo-fixture-build-${app}`;
    if (!FIXTURE_PROJECT.test(project)) throw new Error(`bad build project ${project}`);
    // Docker first: no worktree, npm ci or image build when it would fail at compose up anyway
    await dockerReady(run);
    const scratchDb = assertDb(`nrvo_fixture_build_${key}`);
    const bucket = assertBucket(`nrvo-fixture-${key}`);
    mkdirSync(dirname(work), { recursive: true });
    writeFileSync(log, '');
    for (const f of ['done', 'dump.pgc', 'answers.json', 'meta.json'])
      rmSync(join(dir, f), { force: true });
    rmSync(join(dir, 'objects'), { recursive: true, force: true });

    // 1. build worktree at ref
    if (!existsSync(join(work, '.git'))) {
      await run('git', ['-C', repoRoot, 'worktree', 'prune'], { log });
      await run('git', ['-C', repoRoot, 'worktree', 'add', '--detach', work, ref], { log });
    } else {
      await run('git', ['-C', work, 'checkout', '--detach', ref, '--'], { log });
    }
    // 2. dependencies and the Postgres image
    await ensureNodeModules(repoRoot, work, { run, log });
    await ensureImage(run, { mainRoot: main, log });
    // 3. the build project: a leftover of a dead build is removed first; a live one is not ours
    for (const c of await projectContainers(run, project)) {
      const pid = Number(c.pid);
      if (pid && pid !== process.pid && pidAlive(pid))
        throw new Error(`another fixture build (pid ${pid}) is using ${project}: try again later`);
    }
    await composeDown(run, project, { log });
    try {
      await composeUp(run, project, fixtureVars({ app }), { log });
      const pgPort = await composePort(run, project, 'postgres', 5432, { log });
      const s3Port = await composePort(run, project, 's3', 8333, { log });
      const endpoint = `http://127.0.0.1:${s3Port}`;
      const s3 = opts.s3For?.(endpoint) ?? makeS3({ endpoint, key: S3.key, secret: S3.secret });
      await waitForS3(s3, { timeoutMs: opts.s3TimeoutMs ?? 120_000 });
      await pgExec(run, project, ['createdb', '-U', PG.user, scratchDb], { log });
      await s3.createBucket(bucket);
      // 4. seed (the fixture CLI refuses anything but nrvo_fixture_* / nrvo-fixture-* targets);
      // the user's database, S3, embedding and stt settings are scrubbed from the environment
      const env = { ...process.env };
      for (const k of Object.keys(env))
        if (/^(S3_|DATABASE_URL$|STUDY_DATABASE_URL$|EMBED_URL$|STT_)/.test(k)) delete env[k];
      Object.assign(env, {
        [cfg.dbEnv]: `postgres://${PG.user}:${PG.password}@127.0.0.1:${pgPort}/${scratchDb}`,
        S3_ENDPOINT: endpoint,
        S3_BUCKET: bucket,
        S3_ACCESS_KEY_ID: S3.key,
        S3_SECRET_ACCESS_KEY: S3.secret,
        S3_REGION: S3.region,
        S3_FORCE_PATH_STYLE: '1',
      });
      await run('npm', ['run', '-s', 'fixture', '-w', cfg.workspace], { cwd: work, env, log });
      // 5. answers, dump, objects
      await run('npm', ['run', '-s', 'fixture', '-w', cfg.workspace, '--', '--answers'], {
        cwd: work,
        env,
        log,
        stdoutFile: join(dir, 'answers.json'),
      });
      await pgExec(run, project, ['pg_dump', '-U', PG.user, '-Fc', '-d', scratchDb], {
        log,
        stdoutFile: join(dir, 'dump.pgc'),
      });
      for (const k of await s3.list(bucket)) {
        const target = resolve(dir, 'objects', k);
        if (!target.startsWith(resolve(dir, 'objects') + sep))
          throw new Error(`bad object key: ${k}`);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, await s3.get(bucket, k));
      }
    } finally {
      // 6. the build project goes, data and all
      await composeDown(run, project, { log }).catch((e) =>
        appendFileSync(log, `\ncompose down ${project}: ${e.message}\n`),
      );
    }
    writeFileSync(
      join(dir, 'meta.json'),
      `${JSON.stringify({ key, app, builtAt: new Date().toISOString(), storage: true }, null, 2)}\n`,
    );
    writeFileSync(join(dir, 'done'), '');
    // 7. the build worktree is not left registered in the user's repo; the next build recreates it
    await run('git', ['-C', repoRoot, 'worktree', 'remove', '--force', work], { log }).catch(
      () => {},
    );
    await run('git', ['-C', repoRoot, 'worktree', 'prune'], { log }).catch(() => {});
  }
}

// Gives `work` the node_modules of `from` when their package-lock.json match (hard links when
// both share a filesystem, else a copy), otherwise runs `npm ci` there. A stamp file records the
// lock it was made for, so a later call with the same lock does nothing.
export async function ensureNodeModules(from, work, { run = defaultRun, log } = {}) {
  const sha = lockSha(join(work, 'package-lock.json'));
  const stamp = join(work, 'node_modules', '.nrvo-fixture-lock');
  if (existsSync(stamp) && readFileSync(stamp, 'utf8') === (sha ?? '')) return;
  if (
    sha &&
    sha === lockSha(join(from, 'package-lock.json')) &&
    existsSync(join(from, 'node_modules'))
  ) {
    const copy = async (rel) => {
      rmSync(join(work, rel), { recursive: true, force: true });
      await run('cp', ['-al', join(from, rel), join(work, rel)], { log }).catch(async () => {
        rmSync(join(work, rel), { recursive: true, force: true });
        await run('cp', ['-a', join(from, rel), join(work, rel)], { log });
      });
    };
    await copy('node_modules');
    // a workspace `from` has and `work` doesn't (another branch) has nothing to copy into
    for (const rel of workspaceModules(from))
      if (existsSync(join(work, rel, '..'))) await copy(rel);
  } else {
    await run('npm', ['ci'], { cwd: work, log });
  }
  if (existsSync(join(work, 'node_modules'))) writeFileSync(stamp, sha ?? '');
}

function workspaceModules(repoRoot) {
  const out = [];
  for (const parent of ['apps', 'packages']) {
    const root = join(repoRoot, parent);
    if (!existsSync(root)) continue;
    const entries = execFileSync(
      'find',
      [
        root,
        '-maxdepth',
        '3',
        '-name',
        'node_modules',
        '-type',
        'd',
        '-not',
        '-path',
        '*/node_modules/*',
      ],
      { encoding: 'utf8' },
    );
    for (const p of entries.split('\n').filter(Boolean)) out.push(p.slice(repoRoot.length + 1));
  }
  return out;
}
