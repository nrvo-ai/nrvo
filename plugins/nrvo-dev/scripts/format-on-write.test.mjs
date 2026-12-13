import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { git, nrvoRepo } from './lib/biome-stub.mjs';

const HOOK = fileURLToPath(new URL('./format-on-write.mjs', import.meta.url));

function run(
  file,
  input = JSON.stringify({ tool_name: 'Write', tool_input: { file_path: file } }),
  env = {},
) {
  const t = Date.now();
  const r = spawnSync('node', [HOOK], { input, encoding: 'utf8', env: { ...process.env, ...env } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Date.now() - t < 2000, `took ${Date.now() - t} ms`);
  return r.stdout;
}

test('formats the file and tells Claude when it changed', () => {
  const dir = nrvoRepo();
  const f = join(dir, 'docs.md');
  writeFileSync(f, 'UNFORMATTED\n');
  const out = JSON.parse(run(f));
  assert.equal(readFileSync(f, 'utf8'), 'formatted\n');
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.equal(
    out.hookSpecificOutput.additionalContext,
    'Biome reformatted docs.md; Read it again before the next Edit.',
  );
  assert.equal(run(f), '');
  rmSync(dir, { recursive: true, force: true });
});

test('silent outside a checkout, without Biome, on bad payloads and when Biome crashes', () => {
  const plain = mkdtempSync(join(tmpdir(), 'fow-plain-'));
  writeFileSync(join(plain, 'x.md'), 'UNFORMATTED\n');
  const bare = nrvoRepo({ biome: false });
  writeFileSync(join(bare, 'x.md'), 'UNFORMATTED\n');
  const dir = nrvoRepo();
  writeFileSync(join(dir, 'crash.md'), 'CRASH UNFORMATTED\n');
  for (const out of [
    run(join(plain, 'x.md')),
    run(join(bare, 'x.md')),
    run(join(dir, 'missing.md')),
    run(join(dir, 'crash.md')),
    run(null, 'not json'),
    run(null, '{}'),
  ]) {
    assert.equal(out, '');
  }
  assert.equal(readFileSync(join(bare, 'x.md'), 'utf8'), 'UNFORMATTED\n');
  for (const d of [plain, bare, dir]) rmSync(d, { recursive: true, force: true });
});

test('formats only: leaves safe lint fixes to the gate and npm run lint', () => {
  const dir = nrvoRepo();
  const f = join(dir, 'b.mjs');
  writeFileSync(f, 'UNFORMATTED FIXABLE\n');
  run(f);
  assert.equal(readFileSync(f, 'utf8'), 'formatted FIXABLE\n');
  rmSync(dir, { recursive: true, force: true });
});

test('skips symlinks out of the checkout and gitignored files', () => {
  const dir = nrvoRepo();
  const plain = mkdtempSync(join(tmpdir(), 'fow-out-'));
  writeFileSync(join(plain, 'x.md'), 'UNFORMATTED\n');
  symlinkSync(join(plain, 'x.md'), join(dir, 'link.md'));
  writeFileSync(join(dir, '.gitignore'), 'node_modules\nignored.md\n');
  writeFileSync(join(dir, 'ignored.md'), 'UNFORMATTED\n');
  assert.equal(run(join(dir, 'link.md')), '');
  assert.equal(run(join(dir, 'ignored.md')), '');
  assert.equal(readFileSync(join(plain, 'x.md'), 'utf8'), 'UNFORMATTED\n');
  assert.equal(readFileSync(join(dir, 'ignored.md'), 'utf8'), 'UNFORMATTED\n');
  for (const d of [dir, plain]) rmSync(d, { recursive: true, force: true });
});

test('never runs a Biome the repo commits, or outside nrvo-ai/nrvo', () => {
  const tracked = nrvoRepo();
  git(tracked, 'add', '-f', 'node_modules');
  git(tracked, 'commit', '-qm', 'vendor biome');
  const fork = nrvoRepo({ origin: 'https://github.com/example/other.git' });
  for (const d of [tracked, fork]) {
    writeFileSync(join(d, 'x.md'), 'UNFORMATTED\n');
    assert.equal(run(join(d, 'x.md')), '');
    assert.equal(readFileSync(join(d, 'x.md'), 'utf8'), 'UNFORMATTED\n');
    rmSync(d, { recursive: true, force: true });
  }
});

test('a timeout kills the whole Biome process tree', () => {
  const dir = nrvoRepo();
  const f = join(dir, 'hang.md');
  writeFileSync(f, 'HANG\n');
  assert.equal(run(f, undefined, { NRVO_BIOME_TIMEOUT_MS: '300' }), '');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  assert.equal(readFileSync(f, 'utf8'), 'HANG\n');
  rmSync(dir, { recursive: true, force: true });
});
