import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nrvoRepo } from './lib/biome-stub.mjs';

const HOOK = fileURLToPath(new URL('./format-on-write.mjs', import.meta.url));

function run(
  file,
  input = JSON.stringify({ tool_name: 'Write', tool_input: { file_path: file } }),
) {
  const t = Date.now();
  const r = spawnSync('node', [HOOK], { input, encoding: 'utf8' });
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
