import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { git, nrvoRepo } from './lib/biome-stub.mjs';

const HOOK = fileURLToPath(new URL('./check-lint.mjs', import.meta.url));

function run(cwd, command, env = {}) {
  const t = Date.now();
  const r = spawnSync('node', [HOOK], {
    input: JSON.stringify({ cwd, tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  assert.ok(Date.now() - t < 2000, `took ${Date.now() - t} ms`);
  return r;
}

// A Nrvo-like repo whose branch commits a.mjs changed to `text`.
function changed(text, opts) {
  const dir = nrvoRepo(opts);
  writeFileSync(join(dir, 'a.mjs'), text);
  git(dir, 'commit', '-qam', 'change');
  return dir;
}

test('blocks a push with errors in a changed file, with the findings on stderr', () => {
  const dir = changed('LINT_ERROR\n');
  const log = `${dir}.log`;
  const r = run(dir, 'git push -u origin feat/x', { BIOME_STUB_LOG: log });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^Biome reports errors in files this branch changes/);
  assert.match(r.stderr, /`node_modules\/\.bin\/biome check --write a\.mjs`/);
  assert.match(r.stderr, /checks only the changed files; `npm run lint`/);
  assert.match(r.stderr, /a\.mjs lint\/stub\/error/);
  assert.equal(
    readFileSync(log, 'utf8'),
    'check --files-ignore-unknown=true --no-errors-on-unmatched --diagnostic-level=error a.mjs\n',
  );
  rmSync(log, { force: true });
  rmSync(dir, { recursive: true, force: true });
});

test('checks uncommitted changes too, and gh pr create', () => {
  const dir = nrvoRepo();
  writeFileSync(join(dir, 'a.mjs'), 'LINT_ERROR\n');
  assert.equal(run(dir, 'gh pr create --draft -t x -F body.md').status, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('passes clean files, warnings, no changes and branch deletions', () => {
  const clean = changed('export const a = 2;\n');
  const warn = changed('LINT_WARN\n');
  const none = nrvoRepo();
  const err = changed('LINT_ERROR\n');
  for (const [dir, cmd] of [
    [clean, 'git push'],
    [warn, 'git push origin feat/x'],
    [none, 'git push'],
    [err, 'git push origin --delete feat/x'],
    [err, 'git push origin :feat/x'],
    [err, 'git status && npm test'],
    [err, 'gh pr view'],
  ]) {
    const r = run(dir, cmd);
    assert.equal(r.status, 0, `${cmd}: ${r.stderr}`);
    assert.equal(r.stdout, '');
  }
  for (const d of [clean, warn, none, err]) rmSync(d, { recursive: true, force: true });
});

test('git -C <dir> and cd <dir> && resolve the directory', () => {
  const dir = changed('LINT_ERROR\n');
  const elsewhere = mkdtempSync(join(tmpdir(), 'lint-cwd-'));
  assert.equal(run(elsewhere, `git -C "${dir}" push -u origin feat/x`).status, 2);
  assert.equal(run(elsewhere, `cd ${dir} && gh pr create --draft`).status, 2);
  assert.equal(run(dir, `cd ${elsewhere} && git push`).status, 0);
  assert.equal(run(elsewhere, 'git push').status, 0);
  rmSync(dir, { recursive: true, force: true });
  rmSync(elsewhere, { recursive: true, force: true });
});

test('no Biome or a Biome crash: a systemMessage line, exit 0', () => {
  const bare = changed('LINT_ERROR\n', { biome: false });
  const r = run(bare, 'git push');
  assert.equal(r.status, 0);
  assert.match(
    JSON.parse(r.stdout).systemMessage,
    /Biome is not installed in .*@biomejs\/biome@2\.6\.8/,
  );
  const crash = changed('CRASH\n');
  const c = run(crash, 'git push');
  assert.equal(c.status, 0);
  assert.match(JSON.parse(c.stdout).systemMessage, /lint was not checked/);
  rmSync(bare, { recursive: true, force: true });
  rmSync(crash, { recursive: true, force: true });
});
