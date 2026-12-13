import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findNrvoRoot, lockfileBiomeVersion, resolveBiome, runBiome } from './biome.mjs';
import { git, installStub, nrvoRepo } from './biome-stub.mjs';

const REAL_BIOME = fileURLToPath(new URL('../../../../node_modules/.bin/biome', import.meta.url));
const REPO_BIOME_JSON = fileURLToPath(new URL('../../../../biome.json', import.meta.url));

test('finds the Nrvo root from a subfolder, null elsewhere', () => {
  const dir = nrvoRepo({ biome: false });
  assert.equal(findNrvoRoot(join(dir, 'apps', 'autologger')), dir);
  const plain = mkdtempSync(join(tmpdir(), 'biome-plain-'));
  assert.equal(findNrvoRoot(plain), null);
  assert.equal(lockfileBiomeVersion(dir), '2.6.8');
  assert.equal(lockfileBiomeVersion(plain), null);
  rmSync(dir, { recursive: true, force: true });
  rmSync(plain, { recursive: true, force: true });
});

test('resolves the checkout Biome, else null', () => {
  const dir = nrvoRepo();
  assert.deepEqual(resolveBiome(dir), {
    bin: join(dir, 'node_modules', '.bin', 'biome'),
    version: '2.6.8',
    from: 'checkout',
  });
  const bare = nrvoRepo({ biome: false });
  assert.equal(resolveBiome(bare), null);
  rmSync(dir, { recursive: true, force: true });
  rmSync(bare, { recursive: true, force: true });
});

test("a worktree falls back to the main checkout's Biome only on the pinned version", () => {
  const main = nrvoRepo();
  const wt = `${main}-wt`;
  git(main, 'worktree', 'add', '-q', '-b', 'feat/y', wt);
  assert.equal(existsSync(join(wt, 'node_modules')), false);
  const r = resolveBiome(wt);
  assert.equal(r?.from, 'main');
  assert.equal(r?.bin, join(main, 'node_modules', '.bin', 'biome'));
  installStub(main, '2.0.0');
  assert.equal(resolveBiome(wt), null);
  rmSync(wt, { recursive: true, force: true });
  rmSync(main, { recursive: true, force: true });
});

test('runBiome never throws', () => {
  const r = runBiome('/nonexistent/biome', ['--version'], { cwd: tmpdir() });
  assert.equal(r.status, null);
  assert.ok(r.error);
});

test("the repo's real Biome accepts the hooks' flags", {
  skip: !existsSync(REAL_BIOME) && 'no node_modules/.bin/biome',
}, () => {
  const dir = nrvoRepo({ biome: false });
  copyFileSync(REPO_BIOME_JSON, join(dir, 'biome.json'));
  const md = join(dir, 'table.md');
  writeFileSync(md, '# T\n\n|a|b|\n|-|-|\n|1|22|\n');
  const before = readFileSync(md, 'utf8');
  const write = ['--write', '--files-ignore-unknown=true', '--no-errors-on-unmatched'];
  assert.equal(runBiome(REAL_BIOME, ['format', ...write, md], { cwd: dir }).status, 0);
  assert.equal(runBiome(REAL_BIOME, ['check', ...write, md], { cwd: dir }).status, 0);
  assert.notEqual(readFileSync(md, 'utf8'), before);

  const flags = [
    '--files-ignore-unknown=true',
    '--no-errors-on-unmatched',
    '--diagnostic-level=error',
  ];
  writeFileSync(join(dir, 'bad.mjs'), 'debugger;\n');
  writeFileSync(join(dir, 'x.unknown'), '???\n');
  mkdirSync(join(dir, '.claude'));
  writeFileSync(join(dir, '.claude', 'ignored.mjs'), 'debugger;\n');
  const bad = runBiome(REAL_BIOME, ['check', ...flags, join(dir, 'bad.mjs')], { cwd: dir });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr + bad.stdout, /noDebugger/);
  const skipped = ['x.unknown', join('.claude', 'ignored.mjs')].map((f) => join(dir, f));
  assert.equal(runBiome(REAL_BIOME, ['check', ...flags, ...skipped], { cwd: dir }).status, 0);
  rmSync(dir, { recursive: true, force: true });
});
