// Shared by the Biome hooks (format-on-write.mjs, check-lint.mjs): find the Nrvo checkout a path
// belongs to, find the Biome that checkout pins, and run it without ever throwing.
//
// Trust: the hooks run a program from the checkout's node_modules without a prompt, so they only
// do it in a checkout whose origin remote is this repo (nrvo-ai/nrvo, or an old
// kwcantrell/autologger clone, on github.com) and whose git index tracks nothing under
// node_modules (a cloned repo could commit a fake node_modules/.bin/biome; npm ci installs Biome
// from the registry with the lockfile's integrity hash).
//
// Biome comes from the checkout's own node_modules. A linked worktree without node_modules may use
// the main checkout's Biome, but only when the main checkout passes the same checks and its
// installed version is the one the worktree's package-lock.json pins (another version could
// format or lint differently from CI).

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const MARKER = join('apps', 'autologger', 'server', 'src', 'db', 'schema.ts');
const NRVO_REMOTE =
  /^(https?:\/\/([^/@]+@)?|ssh:\/\/git@|git@)github\.com[:/](nrvo-ai\/nrvo|kwcantrell\/autologger)(\.git)?\/?$/i;
export const GIT_TIMEOUT_MS = 2000;

// git in `dir`; the trimmed stdout, or null on any failure (2 s timeout).
export function git(dir, ...args) {
  try {
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    }).trim();
  } catch {
    return null;
  }
}

// The first folder at or above `start` with a biome.json and the Nrvo marker (the same marker
// guard-edits.mjs uses), or null outside a Nrvo checkout.
export function findNrvoRoot(start) {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, 'biome.json')) && existsSync(join(dir, MARKER))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// True when `root`'s origin remote is this repo.
export function isNrvoOrigin(root) {
  return NRVO_REMOTE.test(git(root, 'remote', 'get-url', 'origin') ?? '');
}

// True when git tracks any file under `root`/node_modules (or git can't tell).
export function tracksNodeModules(root) {
  const out = git(root, 'ls-files', '--', 'node_modules');
  return out === null || out !== '';
}

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
};

// The Biome version package-lock.json pins, or null.
export function lockfileBiomeVersion(root) {
  const v = readJson(join(root, 'package-lock.json'))?.packages?.['node_modules/@biomejs/biome']
    ?.version;
  return typeof v === 'string' ? v : null;
}

const installedVersion = (dir) =>
  readJson(join(dir, 'node_modules', '@biomejs', 'biome', 'package.json'))?.version ?? null;

// The native binary npm installed for this platform (running it directly means a timeout kills
// Biome itself, not only the node wrapper in node_modules/.bin), else the wrapper.
function binaryIn(dir) {
  const ext = process.platform === 'win32' ? '.exe' : '';
  const name = `cli-${process.platform}-${process.arch}`;
  for (const pkg of [name, `${name}-musl`]) {
    const native = join(dir, 'node_modules', '@biomejs', pkg, `biome${ext}`);
    if (existsSync(native)) return native;
  }
  const wrapper = join(dir, 'node_modules', '.bin', 'biome');
  return existsSync(wrapper) ? wrapper : null;
}

// { bin, version, from: 'checkout' | 'main' }, { refused: <why> } when a Biome is installed but
// not trusted, or null when none is installed. Call only for a Nrvo root with a Nrvo origin.
export function resolveBiome(root) {
  const own = binaryIn(root);
  if (own) {
    if (tracksNodeModules(root)) return { refused: `node_modules in ${root} is tracked by git` };
    return { bin: own, version: installedVersion(root), from: 'checkout' };
  }
  const want = lockfileBiomeVersion(root);
  if (!want) return null;
  const common = git(root, 'rev-parse', '--git-common-dir');
  if (!common) return null;
  const main = dirname(resolve(root, common));
  if (main === root || findNrvoRoot(main) !== main || !isNrvoOrigin(main)) return null;
  const bin = binaryIn(main);
  if (!bin || installedVersion(main) !== want) return null;
  if (tracksNodeModules(main)) return { refused: `node_modules in ${main} is tracked by git` };
  return { bin, version: want, from: 'main' };
}

// Runs Biome in its own process group and kills the whole group on timeout (default 3 s, or
// NRVO_BIOME_TIMEOUT_MS), so no orphaned Biome can write a file after the hook returns. Never
// throws; `error` is set on a spawn failure or timeout (status is then null).
export function runBiome(bin, args, { cwd, timeoutMs } = {}) {
  const ms = timeoutMs ?? (Number(process.env.NRVO_BIOME_TIMEOUT_MS) || 3000);
  return new Promise((done) => {
    let stdout = '';
    let stderr = '';
    let error;
    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      done({ status: null, stdout, stderr, error: e });
      return;
    }
    const timer = setTimeout(() => {
      error = new Error(`timed out after ${ms} ms`);
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }, ms);
    child.stdout.on('data', (d) => {
      if (stdout.length < 1_000_000) stdout += d;
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 1_000_000) stderr += d;
    });
    child.on('error', (e) => {
      error = e;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ status: error ? null : code, stdout, stderr, error });
    });
  });
}
