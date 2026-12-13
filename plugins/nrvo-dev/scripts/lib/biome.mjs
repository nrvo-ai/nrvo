// Shared by the Biome hooks (format-on-write.mjs, check-lint.mjs): find the Nrvo checkout a path
// belongs to, find the Biome that checkout pins, and run it without ever throwing.
//
// Biome comes from the checkout's own node_modules. A linked worktree without node_modules may use
// the main checkout's Biome, but only when its installed version is the one the worktree's
// package-lock.json pins (another version could format or lint differently from CI).

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const MARKER = join('apps', 'autologger', 'server', 'src', 'db', 'schema.ts');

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

// { bin, version, from: 'checkout' | 'main' } or null when no usable Biome is installed.
export function resolveBiome(root) {
  const own = join(root, 'node_modules', '.bin', 'biome');
  if (existsSync(own)) return { bin: own, version: installedVersion(root), from: 'checkout' };
  const want = lockfileBiomeVersion(root);
  if (!want) return null;
  let common;
  try {
    common = execFileSync('git', ['-C', root, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
  const main = dirname(resolve(root, common));
  if (main === root) return null;
  const bin = join(main, 'node_modules', '.bin', 'biome');
  if (existsSync(bin) && installedVersion(main) === want)
    return { bin, version: want, from: 'main' };
  return null;
}

// Runs Biome; never throws. `error` is set on a spawn failure or timeout (status is then null).
export function runBiome(bin, args, { cwd, timeoutMs = 8000 } = {}) {
  const r = spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
}
