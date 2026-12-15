import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readSettings } from '../scripts/lib/settings.mjs';
import { startFakeFactory } from './fake-factory.mjs';
import { tempDir } from './tmp.mjs';

const followUps = new URL('../scripts/check-follow-ups.mjs', import.meta.url).pathname;
const stopGate = new URL('../scripts/lead-stop-gate.mjs', import.meta.url).pathname;

// Hooks run in the lead's own session, whose environment carries the launcher's marker.
const LEAD_ENV = { ...process.env, AGENT_FACTORY_LEAD: '1' };
function hook(script, input, env = LEAD_ENV) {
  return spawnSync(process.execPath, [script], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env,
  });
}

function repoWith(repoFile) {
  const dir = tempDir('af-hook-');
  if (repoFile !== undefined) {
    mkdirSync(join(dir, '.claude'));
    writeFileSync(join(dir, '.claude/agent-factory.md'), repoFile);
  }
  return dir;
}

const ghPr = (cwd, body) => ({
  cwd,
  tool_input: { command: `gh pr create --title t --body "${body}"` },
});

test('follow-ups check is inactive without follow_ups: issues', () => {
  const bad = '## Follow-ups\n- do it later';
  for (const file of [undefined, '---\ntest: npm test\n---\n', '---\nfollow_ups: none\n---\n']) {
    const r = hook(followUps, ghPr(repoWith(file), bad));
    assert.equal(r.status, 0);
    assert.equal(r.stderr, '');
  }
});

test('follow-ups check blocks a bullet without an issue link and passes #123', () => {
  const dir = repoWith('---\nfollow_ups: issues\n---\n');
  const bad = hook(followUps, ghPr(dir, '## Follow-ups\n- do it later'));
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /do it later/);
  assert.equal(hook(followUps, ghPr(dir, '## Follow-ups\n- #123 do it later')).status, 0);
  assert.equal(hook(followUps, ghPr(dir, '## Follow-ups\nNone')).status, 0);
  assert.equal(hook(followUps, { cwd: dir, tool_input: { command: 'ls' } }).status, 0);
});

const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

function leadRepo(front) {
  const origin = tempDir('af-origin-');
  git(origin, 'init', '-q', '-b', 'main');
  for (const [k, v] of [
    ['user.email', 'a@b.c'],
    ['user.name', 'a'],
    ['commit.gpgsign', 'false'],
  ]) {
    git(origin, 'config', k, v);
  }
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'base');
  const dir = tempDir('af-lead-');
  execFileSync('git', ['clone', '-q', origin, dir]);
  for (const [k, v] of [
    ['user.email', 'a@b.c'],
    ['user.name', 'a'],
    ['commit.gpgsign', 'false'],
  ]) {
    git(dir, 'config', k, v);
  }
  mkdirSync(join(dir, '.claude'));
  writeFileSync(
    join(dir, '.claude/agent-factory.local.md'),
    `---\nrole: lead\nlead_id: l1\nkey: k1\ndefault_branch: main\n${front}---\nbody\n`,
  );
  return dir;
}
const state = (dir) => readSettings(join(dir, '.claude/agent-factory.local.md')).data;
const commit = (dir) => git(dir, 'commit', '-q', '--allow-empty', '-m', 'work');

test('stop gate ignores non-lead sessions and in_review leads', () => {
  const dir = leadRepo('status: in_review\n');
  commit(dir);
  let r = hook(stopGate, { cwd: dir });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(state(dir).gate_blocks, undefined);

  const orch = repoWith(undefined);
  mkdirSync(join(orch, '.claude'));
  writeFileSync(
    join(orch, '.claude/agent-factory.local.md'),
    '---\nrole: orchestrator\norchestrator_id: o1\nkey: k\nstatus: building\n---\n',
  );
  r = hook(stopGate, { cwd: orch });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(hook(stopGate, { cwd: tmpdir() }).stdout, '');
});

test('stop gate blocks commits after end_reviewed, then lets go on the second block with status blocked', () => {
  const dir = leadRepo('status: building\n');
  const reviewed = git(dir, 'rev-parse', 'HEAD');
  commit(dir);
  const reason =
    'Commits after the end review: run the end review, or move the card to blocked with cards_move and set status: blocked.';

  // No end_reviewed yet: base is the merge-base with origin/main, and HEAD has a commit past it.
  for (const n of [1, 2]) {
    const r = hook(stopGate, { cwd: dir, stop_hook_active: n > 1 });
    assert.equal(r.status, 0);
    assert.deepEqual(JSON.parse(r.stdout), { decision: 'block', reason });
    assert.equal(state(dir).gate_blocks, n);
  }
  const third = hook(stopGate, { cwd: dir, stop_hook_active: true });
  assert.equal(third.stdout, '');
  assert.equal(state(dir).status, 'blocked');

  // A pass resets the counter: end_reviewed at HEAD means nothing is past the review.
  const head = git(dir, 'rev-parse', 'HEAD');
  const file = join(dir, '.claude/agent-factory.local.md');
  writeFileSync(
    file,
    `---\nrole: lead\nlead_id: l1\nkey: k1\ndefault_branch: main\nstatus: building\ngate_blocks: 1\nend_reviewed: ${head}\n---\nbody\n`,
  );
  assert.equal(hook(stopGate, { cwd: dir }).stdout, '');
  assert.equal(state(dir).gate_blocks, 0);
  assert.notEqual(reviewed, head);
});

test('stop gate resets gate_blocks in the same write that sets status blocked', () => {
  const dir = leadRepo('status: building\ngate_blocks: 2\n');
  commit(dir);
  const r = hook(stopGate, { cwd: dir, stop_hook_active: true });
  assert.equal(r.stdout, '');
  assert.equal(state(dir).status, 'blocked');
  assert.equal(state(dir).gate_blocks, 0);
});

// A fake tmux on PATH that logs its argv and names `session` as the pane's session.
function fakeTmuxPath(session) {
  const bin = tempDir('af-bin-');
  const log = join(bin, 'log');
  writeFileSync(
    join(bin, 'tmux'),
    `#!/bin/sh\necho "$@" >> '${log}'\ncase "$1" in display-message) echo '${session}';; esac\nexit 0\n`,
    { mode: 0o755 },
  );
  return { env: { ...LEAD_ENV, PATH: `${bin}:${process.env.PATH}`, TMUX_PANE: '%7' }, log };
}
const hookWithEnv = (script, input, env) =>
  spawnSync(process.execPath, [script], { input: JSON.stringify(input), encoding: 'utf8', env });
const logLines = (log) => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);

test("stop gate ends the lead's own tmux session once it is done, stopped or parked", () => {
  for (const status of ['done', 'stopped', 'parked']) {
    const dir = leadRepo(`status: ${status}\ntmux_session: af-x\n`);
    const t = fakeTmuxPath('af-x');
    const r = hookWithEnv(stopGate, { cwd: dir }, t.env);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.deepEqual(logLines(t.log), [
      'display-message -p -t %7 #{session_name}',
      'kill-session -t %7',
    ]);
  }
});

test("stop gate never ends a session that is not the lead's own, or a lead still working", () => {
  // The pane's session is another one than the lead file names.
  let dir = leadRepo('status: done\ntmux_session: af-x\n');
  let t = fakeTmuxPath('af-other');
  hookWithEnv(stopGate, { cwd: dir }, t.env);
  assert.deepEqual(logLines(t.log), ['display-message -p -t %7 #{session_name}']);
  // A lead in review goes idle, it doesn't exit.
  dir = leadRepo('status: in_review\ntmux_session: af-x\n');
  t = fakeTmuxPath('af-x');
  hookWithEnv(stopGate, { cwd: dir }, t.env);
  assert.deepEqual(logLines(t.log), []);
  // Outside tmux nothing is asked.
  dir = leadRepo('status: done\ntmux_session: af-x\n');
  t = fakeTmuxPath('af-x');
  const { TMUX_PANE, ...noPane } = t.env;
  hookWithEnv(stopGate, { cwd: dir }, noPane);
  assert.deepEqual(logLines(t.log), []);
});

test('follow-ups check also covers pr create through gh-factory', () => {
  const dir = repoWith('---\nfollow_ups: issues\n---\n');
  const viaWrapper = (body) => ({
    cwd: dir,
    tool_input: {
      command: `"/plugin/scripts/gh-factory" "/data" -- pr create --draft --title t --body "${body}"`,
    },
  });
  const bad = hook(followUps, viaWrapper('## Follow-ups\n- do it later'));
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /do it later/);
  assert.equal(hook(followUps, viaWrapper('## Follow-ups\n- #123 do it later')).status, 0);
});

test('stop gate leaves a resumed lead running once its status is reset from parked', () => {
  // A reopened PR: the lead set status back to building from the card's lane, nothing unreviewed.
  const dir = leadRepo('status: building\ntmux_session: af-x\n');
  const t = fakeTmuxPath('af-x');
  const r = hookWithEnv(stopGate, { cwd: dir }, t.env);
  assert.equal(r.stdout, '');
  assert.deepEqual(logLines(t.log), []);
});

test("stop gate acts only in the lead's own session (AGENT_FACTORY_LEAD=1)", () => {
  // A person's own claude in a lead folder: no block, no write, no session ended.
  const { AGENT_FACTORY_LEAD, ...personEnv } = LEAD_ENV;
  const dir = leadRepo('status: building\n');
  commit(dir);
  const r = hook(stopGate, { cwd: dir }, personEnv);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(state(dir).gate_blocks, undefined);
  const done = leadRepo('status: done\ntmux_session: af-x\n');
  const t = fakeTmuxPath('af-x');
  const { AGENT_FACTORY_LEAD: _, ...noMarker } = t.env;
  hookWithEnv(stopGate, { cwd: done }, noMarker);
  assert.deepEqual(logLines(t.log), []);
});

// Async on purpose: the fake Factory lives in this process.
const hookAsync = (args, input, env = LEAD_ENV) =>
  new Promise((resolve) => {
    const c = spawn(process.execPath, [stopGate, ...args], { env });
    let stdout = '';
    c.stdout.on('data', (d) => (stdout += d));
    c.on('close', (status) => resolve({ status, stdout }));
    c.stdin.end(JSON.stringify(input));
  });

test('stop gate moves the card to blocked when it lets a lead stop with unreviewed commits', async () => {
  const moves = [];
  const f = await startFakeFactory({
    'cards.move': (input) => (moves.push(input), { id: input.cardId, lane: 'blocked' }),
  });
  try {
    const dataDir = tempDir('af-data-');
    writeFileSync(
      join(dataDir, 'credentials.json'),
      JSON.stringify({ factoryUrl: f.url, token: 'pat' }),
    );
    const dir = leadRepo('status: building\ncard_id: card_1\ngate_blocks: 2\n');
    commit(dir);
    const r = await hookAsync([dataDir], { cwd: dir, stop_hook_active: true });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.equal(state(dir).status, 'blocked');
    assert.deepEqual(moves, [
      {
        agent: { leadId: 'l1', key: 'k1' },
        cardId: 'card_1',
        lane: 'blocked',
        reason: 'stopped with unreviewed commits',
      },
    ]);
    assert.equal(f.calls[0].auth, 'Bearer pat');
    // A block (not yet the loop guard) moves nothing.
    const again = leadRepo('status: building\ncard_id: card_1\n');
    commit(again);
    await hookAsync([dataDir], { cwd: again });
    assert.equal(moves.length, 1);
  } finally {
    await f.close();
  }
});

test('stop gate still lets the lead stop when Factory is unreachable', async () => {
  const dataDir = tempDir('af-data-');
  // Nothing listens there.
  writeFileSync(
    join(dataDir, 'credentials.json'),
    JSON.stringify({ factoryUrl: 'http://127.0.0.1:9', token: 'pat' }),
  );
  const dir = leadRepo('status: building\ncard_id: card_1\ngate_blocks: 2\n');
  commit(dir);
  const started = Date.now();
  const r = await hookAsync([dataDir], { cwd: dir, stop_hook_active: true });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(state(dir).status, 'blocked');
  assert.ok(Date.now() - started < 8000);
});
