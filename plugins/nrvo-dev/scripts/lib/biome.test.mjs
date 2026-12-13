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
import {
  findNrvoRoot,
  isNrvoOrigin,
  lockfileBiomeVersion,
  resolveBiome,
  runBiome,
} from './biome.mjs';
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

test('refuses a Biome under a node_modules git tracks', () => {
  const dir = nrvoRepo();
  git(dir, 'add', '-f', 'node_modules');
  git(dir, 'commit', '-qm', 'vendor');
  assert.match(resolveBiome(dir).refused, /tracked by git/);
  assert.equal(isNrvoOrigin(dir), true);
  const fork = nrvoRepo({ biome: false, origin: 'https://github.com/example/other.git' });
  assert.equal(isNrvoOrigin(fork), false);
  for (const [url, ok] of [
    ['git@github.com:nrvo-ai/nrvo.git', true],
    ['https://github.com/kwcantrell/autologger', true],
    ['https://github.com/someone/autologger-fork.git', false],
    ['https://github.com/nrvo-ai/nrvo-evil.git', false],
    ['https://evil.example/nrvo-ai/nrvo.git', false],
    ['https://evil.example/github.com/nrvo-ai/nrvo.git', false],
    ['ssh://git@github.com/nrvo-ai/nrvo.git', true],
  ]) {
    git(fork, 'remote', 'set-url', 'origin', url);
    assert.equal(isNrvoOrigin(fork), ok, url);
  }
  for (const d of [dir, fork]) rmSync(d, { recursive: true, force: true });
});

test('runBiome never throws', async () => {
  const r = await runBiome('/nonexistent/biome', ['--version'], { cwd: tmpdir() });
  assert.equal(r.status, null);
  assert.ok(r.error);
});

test("the repo's real Biome accepts the hooks' flags", {
  skip: !existsSync(REAL_BIOME) && 'no node_modules/.bin/biome',
}, async () => {
  const dir = nrvoRepo({ biome: false });
  copyFileSync(REPO_BIOME_JSON, join(dir, 'biome.json'));
  const md = join(dir, 'table.md');
  writeFileSync(md, '# T\n\n|a|b|\n|-|-|\n|1|22|\n');
  const before = readFileSync(md, 'utf8');
  const write = ['--write', '--files-ignore-unknown=true', '--no-errors-on-unmatched'];
  assert.equal(
    (await runBiome(REAL_BIOME, ['format', ...write, '--', md], { cwd: dir })).status,
    0,
  );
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
  const bad = await runBiome(REAL_BIOME, ['check', ...flags, '--', 'bad.mjs'], { cwd: dir });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr + bad.stdout, /noDebugger/);
  const skipped = ['x.unknown', join('.claude', 'ignored.mjs')].map((f) => join(dir, f));
  assert.equal(
    (await runBiome(REAL_BIOME, ['check', ...flags, '--', ...skipped], { cwd: dir })).status,
    0,
  );
  rmSync(dir, { recursive: true, force: true });
});
