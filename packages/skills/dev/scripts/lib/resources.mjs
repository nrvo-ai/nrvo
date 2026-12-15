// Names, port blocks and ownership guards for worktree dev stacks. Everything that removes a
// compose project, drops a database, deletes a bucket or kills a process goes through assertOurs
// first: it refuses anything that is not provably a resource of that worktree (the user's own
// stack included).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { mainSettings, readSettings, writeSettings } from './settings.mjs';

const MAX_NAME = 48;
const BLOCK = 10;

export class NotOursError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotOursError';
    this.exitCode = 3;
  }
}

export const APP_NAMES = ['autologger', 'study'];

const cleanName = (worktreeName) => {
  const clean = String(worktreeName ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_');
  if (!/[a-z0-9]/.test(clean)) throw new NotOursError(`bad worktree name: ${worktreeName}`);
  return clean;
};

// A worktree's compose project: `nrvo-wt-<clean name, at most 30 characters>-<8 hex of the
// sha256 of its absolute path>`, so names that clean or truncate to the same text (foo_bar,
// foo-bar, foo.bar) and the same worktree name in two repos get their own project.
export function projectName(worktreeName, path) {
  const clean = cleanName(worktreeName);
  if (typeof path !== 'string' || !isAbsolute(path))
    throw new NotOursError(`no absolute path for worktree ${worktreeName}: ${path}`);
  const hash = createHash('sha256').update(resolve(path)).digest('hex').slice(0, 8);
  return `nrvo-wt-${clean.replace(/_/g, '-').slice(0, 30)}-${hash}`;
}

// The databases and buckets inside a worktree's project (one Postgres server and one S3 hold both
// apps'). These need no hash: they live in the project's own containers. The wt_ / wt-
// prefixes stay on purpose: a wrong port would never reach a user database or bucket of that name.
function dataNames(worktreeName) {
  const clean = cleanName(worktreeName);
  const db = `wt_${clean.replace(/-/g, '_')}`.slice(0, MAX_NAME);
  const bucket = `wt-${clean.replace(/_/g, '-')}`.slice(0, MAX_NAME);
  return {
    dbs: Object.fromEntries(APP_NAMES.map((a) => [a, `${db}_${a}`])),
    buckets: Object.fromEntries(APP_NAMES.map((a) => [a, `${bucket}-${a}`])),
    testDbs: [`${db}_test`, `${db}_test_study`],
  };
}

export function resourceNames(worktreeName, path) {
  return { project: projectName(worktreeName, path), ...dataNames(worktreeName) };
}

// The worktree's test databases, in its own Postgres: `<…>_test` (TEST_DATABASE_URL for the
// server and module tests) and `<…>_test_study` (Study's tests add `_study` to that URL).
export function testDbNames(worktreeName) {
  return dataNames(worktreeName).testDbs;
}

function commandLine(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
  } catch {
    try {
      return execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' });
    } catch {
      return '';
    }
  }
}

// True when `path` appears in `cmd` as a whole path: not followed by more name characters, so
// .../agent-1 does not match a process of .../agent-10.
export function pathInCommand(cmd, path) {
  const p = path.replace(/\/+$/, '');
  for (let i = cmd.indexOf(p); i >= 0; i = cmd.indexOf(p, i + 1)) {
    const next = cmd[i + p.length];
    if (next === undefined || next === '/' || /\s/.test(next)) return true;
  }
  return false;
}

export function assertOurs(kind, value, wt) {
  if (!wt || typeof wt.name !== 'string' || wt.name === '')
    throw new NotOursError('no worktree given');
  if (kind === 'project') {
    const expected = projectName(wt.name, wt.path);
    if (value !== expected)
      throw new NotOursError(`project ${value} is not ${wt.name}'s (expected ${expected})`);
    return;
  }
  if (kind === 'db' || kind === 'bucket') {
    const names = dataNames(wt.name)[`${kind}s`];
    if (!Object.values(names).includes(value))
      throw new NotOursError(`${kind} ${value} is not ${wt.name}'s`);
    return;
  }
  if (kind === 'test_db') {
    if (!testDbNames(wt.name).includes(value))
      throw new NotOursError(`test database ${value} is not ${wt.name}'s`);
    return;
  }
  if (kind === 'pid') {
    const pid = Number(value);
    if (!Number.isInteger(pid) || pid <= 1 || !(wt.pids ?? []).includes(pid))
      throw new NotOursError(`pid ${value} is not recorded for ${wt.name}`);
    if (
      !isAbsolute(wt.path ?? '') ||
      wt.path.length < 8 ||
      !pathInCommand(commandLine(pid), wt.path)
    )
      throw new NotOursError(`pid ${value} does not run inside ${wt.path}`);
    return;
  }
  throw new NotOursError(`unknown kind: ${kind}`);
}

export function portIsFree(port) {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

async function withLock(repoRoot, fn) {
  const dir = join(repoRoot, '.claude', 'nrvo-dev');
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, 'alloc.lock');
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30_000) unlinkSync(lock); // abandoned lock
      } catch {}
      if (Date.now() > deadline) throw new Error(`could not take ${lock} within 10 s`);
      await new Promise((r) => setTimeout(r, 25 + Math.random() * 25));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      unlinkSync(lock);
    } catch {}
  }
}

// the user's own stack: web and API ports, Postgres (54329, 54339) and S3 (9000, 9010)
const RESERVED = [5173, 18081, 5183, 8790, 54329, 54339, 9000, 9010];

function parseRange(raw) {
  const m = /^(\d+)-(\d+)$/.exec(String(raw));
  const [lo, hi] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
  if (!m || lo < 1024 || hi > 65535 || lo > hi)
    throw new Error(`port_range must be LO-HI with 1024 <= LO <= HI <= 65535, got: ${raw}`);
  return [lo, hi];
}

function gitWorktrees(repoRoot) {
  const out = execFileSync('git', ['-C', repoRoot, 'worktree', 'list', '--porcelain'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length));
}

export const portsOf = (base) => ({
  autologger_api: base,
  autologger_web: base + 1,
  study_api: base + 2,
  study_web: base + 3,
  pg: base + 4,
  s3: base + 5,
});

export async function allocateBlock(
  repoRoot,
  worktreeName,
  isFree = portIsFree,
  listWorktrees = gitWorktrees,
) {
  return withLock(repoRoot, async () => {
    const data = mainSettings(repoRoot);
    const [lo, hi] = parseRange(data.port_range ?? '20000-20999');
    let listed = null;
    try {
      listed = listWorktrees(repoRoot);
    } catch {} // not a git checkout or git failed: fall back to the default worktree folder
    const file = join(repoRoot, '.claude', 'nrvo-dev.local.md');
    const live = {};
    for (const [name, base] of Object.entries(data.allocations ?? {}))
      if (
        name === worktreeName ||
        (listed
          ? listed.some((p) => basename(p) === name && existsSync(p))
          : existsSync(join(repoRoot, '.claude', 'worktrees', name)))
      )
        live[name] = base;
    const taken = new Set(Object.values(live));
    let base = live[worktreeName];
    if (base === undefined) {
      for (let b = lo; b + BLOCK - 1 <= hi; b += BLOCK) {
        if (taken.has(b)) continue;
        const ports = Object.values(portsOf(b));
        if (RESERVED.some((r) => r >= b && r < b + BLOCK)) continue;
        if ((await Promise.all(ports.map((p) => isFree(p)))).every(Boolean)) {
          base = b;
          break;
        }
      }
      if (base === undefined) throw new Error(`no free port block in ${lo}-${hi}`);
      live[worktreeName] = base;
    }
    writeSettings(file, { ...data, allocations: live }, readSettings(file)?.body ?? '');
    return portsOf(base);
  });
}

// Forgets the block recorded for `worktreeName` (its ports become free for other worktrees).
export async function freeBlock(repoRoot, worktreeName) {
  return withLock(repoRoot, async () => {
    const file = join(repoRoot, '.claude', 'nrvo-dev.local.md');
    const existing = readSettings(file);
    if (!existing?.data.allocations || !(worktreeName in existing.data.allocations)) return;
    const allocations = { ...existing.data.allocations };
    delete allocations[worktreeName];
    writeSettings(file, { ...existing.data, allocations }, existing.body);
  });
}
