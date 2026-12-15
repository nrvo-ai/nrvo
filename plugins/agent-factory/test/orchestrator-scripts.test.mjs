// The orchestrator's own scripts: orchestrator-register.mjs, orchestrator-state.mjs and
// orc-call.mjs. They keep the orchestrator's key out of the model's tool calls: the key is read
// and written only by them, and never printed.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { STATE_FILE } from '../scripts/lib/agent.mjs';
import { readSettings, writeSettings } from '../scripts/lib/settings.mjs';
import { startFakeFactory } from './fake-factory.mjs';
import { tempDir } from './tmp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const REGISTER = join(here, '..', 'scripts', 'orchestrator-register.mjs');
const STATE = join(here, '..', 'scripts', 'orchestrator-state.mjs');
const CALL = join(here, '..', 'scripts', 'orc-call.mjs');
const PAT = 'fpat_person_token';
const OLD_KEY = 'fak_old_key_123';
const NEW_KEY = 'fak_new_key_456';

// Async on purpose: the fake Factory lives in this process.
const run = (script, args) =>
  new Promise((resolve) => {
    const c = spawn(process.execPath, [script, ...args], { env: process.env });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => (stdout += d));
    c.stderr.on('data', (d) => (stderr += d));
    c.on('close', (status) => resolve({ status, stdout, stderr }));
    c.stdin.end();
  });

function setup(factoryUrl, state) {
  const orc = tempDir('af-orc-');
  const dataDir = join(orc, 'data');
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({ factoryUrl, token: PAT }), {
    mode: 0o600,
  });
  if (state) writeSettings(join(orc, STATE_FILE), state.data, state.body ?? '');
  return { orc, dataDir, file: join(orc, STATE_FILE) };
}

const noSecret = (r) => {
  for (const s of [OLD_KEY, NEW_KEY, PAT]) {
    assert.ok(!r.stdout.includes(s), `stdout holds a secret: ${r.stdout}`);
    assert.ok(!r.stderr.includes(s), `stderr holds a secret: ${r.stderr}`);
  }
};

const saved = {
  role: 'orchestrator',
  team_id: 'team_1',
  orchestrator_id: 'orc_old',
  key: OLD_KEY,
  host: 'box',
  max_leads: 5,
  clones_dir: '/srv/repos',
  trust_clones: true,
  allow_rules: 'declined',
  stopped_at: '2026-12-13T00:00:00.000Z',
};

test('orchestrator-register registers when there is no state file, writes it 0600 and prints no key', async () => {
  const f = await startFakeFactory({
    'orchestrator.register': () => ({ orchestratorId: 'orc_new', key: NEW_KEY }),
  });
  try {
    const { orc, dataDir, file } = setup(f.url);
    const r = await run(REGISTER, [
      '--data-dir',
      dataDir,
      orc,
      '--team',
      'team_1',
      '--host',
      'box1',
    ]);
    assert.equal(r.status, 0, r.stderr);
    noSecret(r);
    assert.deepEqual(JSON.parse(r.stdout), { orchestratorId: 'orc_new', reused: false });
    assert.equal(r.stderr, '');
    assert.deepEqual(
      f.calls.map((c) => [c.op, c.input, c.auth]),
      [['orchestrator.register', { teamId: 'team_1', host: 'box1' }, `Bearer ${PAT}`]],
    );
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readSettings(file).data, {
      role: 'orchestrator',
      team_id: 'team_1',
      orchestrator_id: 'orc_new',
      key: NEW_KEY,
      host: 'box1',
      max_leads: 3,
      clones_dir: '~/.agent-factory/repos',
    });
  } finally {
    await f.close();
  }
});

test('orchestrator-register uses the hostname when --host is not given', async () => {
  const f = await startFakeFactory({
    'orchestrator.register': () => ({ orchestratorId: 'orc_new', key: NEW_KEY }),
  });
  try {
    const { orc, dataDir, file } = setup(f.url);
    const r = await run(REGISTER, ['--data-dir', dataDir, orc, '--team', 'team_1']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(f.calls[0].input.host, hostname());
    assert.equal(readSettings(file).data.host, hostname());
  } finally {
    await f.close();
  }
});

test('orchestrator-register reuses a saved registration that answers the heartbeat, keeping every other field', async () => {
  const f = await startFakeFactory({
    'orchestrator.heartbeat': () => ({}),
    'orchestrator.register': () => ({ orchestratorId: 'orc_new', key: NEW_KEY }),
  });
  try {
    const { orc, dataDir, file } = setup(f.url, { data: saved, body: 'notes\n' });
    const r = await run(REGISTER, [
      '--data-dir',
      dataDir,
      orc,
      '--team',
      'team_1',
      '--host',
      'box',
    ]);
    assert.equal(r.status, 0, r.stderr);
    noSecret(r);
    assert.deepEqual(JSON.parse(r.stdout), { orchestratorId: 'orc_old', reused: true });
    assert.deepEqual(
      f.calls.map((c) => [c.op, c.input]),
      [['orchestrator.heartbeat', { orchestratorId: 'orc_old', key: OLD_KEY }]],
    );
    const { data, body } = readSettings(file);
    // stopped_at goes: running /agent-factory:orchestrate resumes the factory.
    const { stopped_at, ...kept } = saved;
    assert.deepEqual(data, kept);
    assert.equal(body, 'notes\n');
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally {
    await f.close();
  }
});

test('orchestrator-register registers again when the heartbeat fails, keeping every other field', async () => {
  const f = await startFakeFactory({
    'orchestrator.heartbeat': () => ({ error: { code: 'unauthenticated', message: 'retired' } }),
    'orchestrator.register': () => ({ orchestratorId: 'orc_new', key: NEW_KEY }),
  });
  try {
    const { orc, dataDir, file } = setup(f.url, { data: saved, body: 'notes\n' });
    const r = await run(REGISTER, [
      '--data-dir',
      dataDir,
      orc,
      '--team',
      'team_1',
      '--host',
      'box2',
    ]);
    assert.equal(r.status, 0, r.stderr);
    noSecret(r);
    assert.deepEqual(JSON.parse(r.stdout), { orchestratorId: 'orc_new', reused: false });
    assert.deepEqual(
      f.calls.map((c) => c.op),
      ['orchestrator.heartbeat', 'orchestrator.register'],
    );
    const { stopped_at, ...kept } = saved;
    assert.deepEqual(readSettings(file).data, {
      ...kept,
      orchestrator_id: 'orc_new',
      key: NEW_KEY,
      host: 'box2',
    });
    assert.equal(readSettings(file).body, 'notes\n');
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally {
    await f.close();
  }
});

test('orchestrator-register registers for a different team instead of reusing', async () => {
  const f = await startFakeFactory({
    'orchestrator.heartbeat': () => ({}),
    'orchestrator.register': () => ({ orchestratorId: 'orc_new', key: NEW_KEY }),
  });
  try {
    const { orc, dataDir, file } = setup(f.url, { data: saved });
    const r = await run(REGISTER, [
      '--data-dir',
      dataDir,
      orc,
      '--team',
      'team_2',
      '--host',
      'box',
    ]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { orchestratorId: 'orc_new', reused: false });
    assert.deepEqual(
      f.calls.map((c) => [c.op, c.input]),
      [['orchestrator.register', { teamId: 'team_2', host: 'box' }]],
    );
    assert.equal(readSettings(file).data.team_id, 'team_2');
  } finally {
    await f.close();
  }
});

test('orchestrator-register refuses a lead folder and changes nothing', async () => {
  const f = await startFakeFactory({
    'orchestrator.register': () => ({ orchestratorId: 'orc_new', key: NEW_KEY }),
  });
  try {
    const lead = { role: 'lead', lead_id: 'lead_1', key: OLD_KEY, card_id: 'c1' };
    const { orc, dataDir, file } = setup(f.url, { data: lead });
    const before = readFileSync(file, 'utf8');
    const r = await run(REGISTER, ['--data-dir', dataDir, orc, '--team', 'team_1']);
    assert.equal(r.status, 1);
    noSecret(r);
    assert.match(r.stderr, /lead/);
    assert.equal(f.calls.length, 0);
    assert.equal(readFileSync(file, 'utf8'), before);
  } finally {
    await f.close();
  }
});

test('orchestrator-register fails without a key in its output when Factory refuses', async () => {
  const f = await startFakeFactory({
    'orchestrator.register': () => ({ error: { code: 'forbidden', message: 'not a member' } }),
  });
  try {
    const { orc, dataDir, file } = setup(f.url);
    const r = await run(REGISTER, ['--data-dir', dataDir, orc, '--team', 'team_1']);
    assert.equal(r.status, 1);
    noSecret(r);
    assert.match(r.stderr, /forbidden/);
    assert.equal(r.stdout, '');
    assert.equal(existsSync(file), false);
  } finally {
    await f.close();
  }
});

test('orchestrator-register masks the saved key and the token in an error Factory echoes', async () => {
  const f = await startFakeFactory({
    'orchestrator.heartbeat': () => ({
      error: { code: 'unauthenticated', message: `bad key ${OLD_KEY}` },
    }),
    'orchestrator.register': () => ({
      error: { code: 'forbidden', message: `token ${PAT} and key ${OLD_KEY} refused` },
    }),
  });
  try {
    const { orc, dataDir } = setup(f.url, { data: saved });
    const r = await run(REGISTER, ['--data-dir', dataDir, orc, '--team', 'team_1']);
    assert.equal(r.status, 1);
    noSecret(r);
    assert.match(r.stderr, /\(forbidden\): token \[key\] and key \[key\] refused/);
  } finally {
    await f.close();
  }
});

test('orchestrator-register needs the saved credentials and its arguments', async () => {
  const orc = tempDir('af-orc-');
  const r = await run(REGISTER, ['--data-dir', join(orc, 'nothing'), orc, '--team', 'team_1']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /credentials/);
  for (const args of [[], ['--data-dir', orc, orc], [orc, '--team', 't']]) {
    const u = await run(REGISTER, args);
    assert.equal(u.status, 2);
    assert.match(u.stderr, /usage/);
  }
});

test('orchestrator-state prints the state without the key', async () => {
  const { orc } = setup('http://127.0.0.1:1', { data: saved });
  const r = await run(STATE, [orc]);
  assert.equal(r.status, 0, r.stderr);
  noSecret(r);
  const { key, ...rest } = saved;
  assert.deepEqual(JSON.parse(r.stdout), { ...rest, has_key: true });
});

test("orchestrator-state prints {} with no state file, and hides a lead file's key too", async () => {
  const empty = tempDir('af-orc-');
  const r = await run(STATE, [empty]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {});
  const { orc } = setup('http://127.0.0.1:1', {
    data: { role: 'lead', lead_id: 'lead_1', key: OLD_KEY },
  });
  const l = await run(STATE, [orc]);
  noSecret(l);
  assert.deepEqual(JSON.parse(l.stdout), { role: 'lead', lead_id: 'lead_1', has_key: true });
});

test('orchestrator-state --set writes only the allowed settings, keeping every other field, 0600', async () => {
  const { trust_clones, allow_rules, ...unset } = saved;
  const { orc, file } = setup('http://127.0.0.1:1', { data: unset, body: 'notes\n' });
  const r = await run(STATE, [
    orc,
    '--set',
    'trust_clones=false',
    '--set',
    'allow_rules=declined',
    '--set',
    'max_leads=4',
    '--set',
    'clones_dir=/data/repos',
  ]);
  assert.equal(r.status, 0, r.stderr);
  noSecret(r);
  const { data, body } = readSettings(file);
  assert.deepEqual(data, {
    ...saved,
    trust_clones: false,
    allow_rules: 'declined',
    max_leads: 4,
    clones_dir: '/data/repos',
  });
  assert.equal(body, 'notes\n');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(r.stdout).trust_clones, false);
  assert.equal(JSON.parse(r.stdout).has_key, true);
});

test("orchestrator-state --set refuses other fields, bad values and a folder that is not an orchestrator's", async () => {
  const { orc, file } = setup('http://127.0.0.1:1', { data: saved });
  const before = readFileSync(file, 'utf8');
  for (const set of [
    'key=x',
    'orchestrator_id=x',
    'role=lead',
    'team_id=t',
    'stopped_at=x',
    'trust_clones=yes',
    'max_leads=0',
    'max_leads=two',
    'allow_rules=yes',
    'clones_dir=',
    'nonsense',
  ]) {
    const r = await run(STATE, [orc, '--set', set]);
    assert.equal(r.status, 2, set);
    noSecret(r);
  }
  assert.equal(readFileSync(file, 'utf8'), before);
  const empty = tempDir('af-orc-');
  const none = await run(STATE, [empty, '--set', 'trust_clones=true']);
  assert.equal(none.status, 1);
  assert.equal(existsSync(join(empty, STATE_FILE)), false);
});

// orc-call
function orcSetup(handlers) {
  return startFakeFactory(handlers).then((f) => ({ f, ...setup(f.url, { data: saved }) }));
}

test("orc-call injects the orchestrator's id and key and prints only the result", async () => {
  const card = { id: 'c1', title: 'Add CSV export', lane: 'starting' };
  const { f, orc, dataDir } = await orcSetup({
    'cards.claim': () => card,
    'cards.move': () => ({ ...card, lane: 'blocked' }),
    'inbox.wait': () => [{ id: 'm1', kind: 'new_request', body: 'hi' }],
    'inbox.ack': () => ({}),
  });
  try {
    const me = { orchestratorId: 'orc_old', key: OLD_KEY };
    const cases = [
      ['cards_claim', { cardId: 'c1' }, 'cards.claim', { cardId: 'c1', ...me }, card],
      [
        'cards_move',
        { cardId: 'c1', lane: 'blocked', reason: 'launch failed: x' },
        'cards.move',
        { cardId: 'c1', lane: 'blocked', reason: 'launch failed: x', agent: me },
        { ...card, lane: 'blocked' },
      ],
      [
        'inbox_wait',
        null,
        'inbox.wait',
        { agent: me },
        [{ id: 'm1', kind: 'new_request', body: 'hi' }],
      ],
      ['inbox_ack', { messageId: 'm1' }, 'inbox.ack', { messageId: 'm1', agent: me }, {}],
    ];
    for (const [op, input, rpcOp, sent, result] of cases) {
      const args = ['--data-dir', dataDir, orc, op, ...(input ? [JSON.stringify(input)] : [])];
      const r = await run(CALL, args);
      assert.equal(r.status, 0, r.stderr);
      noSecret(r);
      assert.deepEqual(JSON.parse(r.stdout), result);
      const call = f.calls.at(-1);
      assert.equal(call.op, rpcOp);
      assert.deepEqual(call.input, sent);
      assert.equal(call.auth, `Bearer ${PAT}`);
    }
  } finally {
    await f.close();
  }
});

test('orc-call reports a Factory error by code, and masks the key if Factory echoes it', async () => {
  const { f, orc, dataDir } = await orcSetup({
    'cards.claim': () => ({ error: { code: 'conflict', message: 'already claimed' } }),
    'inbox.wait': (input) => [{ id: 'm1', body: `echo ${input.agent.key}` }],
  });
  try {
    const r = await run(CALL, ['--data-dir', dataDir, orc, 'cards_claim', '{"cardId":"c1"}']);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^orc-call: conflict: already claimed$/m);
    const e = await run(CALL, ['--data-dir', dataDir, orc, 'inbox_wait']);
    assert.equal(e.status, 0, e.stderr);
    noSecret(e);
    assert.equal(JSON.parse(e.stdout)[0].body, 'echo [key]');
  } finally {
    await f.close();
  }
});

test('orc-call refuses other ops, input carrying credentials, and a folder with no orchestrator', async () => {
  const { f, orc, dataDir } = await orcSetup({});
  try {
    for (const args of [
      [orc, 'orchestrator_register', '{}'],
      [orc, 'github_token', '{}'],
      [orc, 'constructor'],
      [orc, 'toString'],
      [orc, '__proto__'],
      [orc, 'hasOwnProperty', '{}'],
      [orc, 'cards_claim', '{"cardId":"c1","key":"x"}'],
      [orc, 'cards_move', '{"cardId":"c1","agent":{"leadId":"l","key":"x"}}'],
      [orc, 'cards_claim', '{"cardId":"c1","orchestratorId":"o"}'],
      [orc, 'cards_claim', 'not json'],
      [orc, 'cards_claim', '[1]'],
    ]) {
      const r = await run(CALL, ['--data-dir', dataDir, ...args]);
      assert.equal(r.status, 2, args.join(' '));
      noSecret(r);
    }
    const empty = tempDir('af-orc-');
    const none = await run(CALL, ['--data-dir', dataDir, empty, 'inbox_wait']);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /orchestrator/);
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});
