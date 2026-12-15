// Runs whichever check-follow-ups.mjs sits beside this file: the shared hook nrvo-dev and
// agent-factory both ship, against that plugin's own lib/settings.mjs.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const hook = fileURLToPath(new URL('./check-follow-ups.mjs', import.meta.url));

function repo({ optIn, origin }) {
  const dir = mkdtempSync(join(tmpdir(), 'follow-ups-'));
  execFileSync('git', ['init', '-q', dir]);
  if (origin) execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin]);
  if (optIn) {
    mkdirSync(join(dir, '.claude'));
    writeFileSync(join(dir, '.claude/agent-factory.md'), '---\nfollow_ups: issues\n---\n');
  }
  return dir;
}

function run(cwd, body, prefix = 'gh pr create') {
  writeFileSync(join(cwd, 'body.md'), body);
  const input = JSON.stringify({ cwd, tool_input: { command: `${prefix} -F body.md` } });
  return spawnSync(process.execPath, [hook], { input, encoding: 'utf8' });
}

const untracked = '## Follow-ups\n- tidy later\n';

test('blocks an untracked follow-up in a repo that opts in', () => {
  const dir = repo({ optIn: true });
  const r = run(dir, untracked);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not tracked as issues/);
  rmSync(dir, { recursive: true });
});

test('blocks from a subdirectory of a repo that opts in', () => {
  const dir = repo({ optIn: true });
  mkdirSync(join(dir, 'apps/web'), { recursive: true });
  writeFileSync(join(dir, 'apps/web/body.md'), untracked);
  const input = JSON.stringify({
    cwd: join(dir, 'apps/web'),
    tool_input: { command: 'gh pr create -F body.md' },
  });
  assert.equal(spawnSync(process.execPath, [hook], { input, encoding: 'utf8' }).status, 2);
  rmSync(dir, { recursive: true });
});

test('passes issue-linked follow-ups and None', () => {
  const dir = repo({ optIn: true });
  assert.equal(run(dir, '## Follow-ups\n- #12 tidy\n').status, 0);
  assert.equal(run(dir, '## Follow-ups\nNone\n').status, 0);
  rmSync(dir, { recursive: true });
});

test('does nothing in a repo without the setting', () => {
  const dir = repo({ optIn: false, origin: 'https://github.com/nrvo-ai/nrvo.git' });
  assert.equal(run(dir, untracked).status, 0);
  rmSync(dir, { recursive: true });
});

test('matches the gh-factory wrapper', () => {
  const dir = repo({ optIn: true });
  assert.equal(run(dir, untracked, 'gh-factory /d -- pr create').status, 2);
  rmSync(dir, { recursive: true });
});
