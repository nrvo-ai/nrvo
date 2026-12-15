import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { STATE_FILE } from '../scripts/lib/agent.mjs';
import { readSettings, writeSettings } from '../scripts/lib/settings.mjs';
import { leadStatus } from '../scripts/status.mjs';
import { stopLeads } from '../scripts/stop.mjs';
import { startFakeFactory } from './fake-factory.mjs';
import { tempDir } from './tmp.mjs';

const tmp = () => realpathSync(tempDir('af-status-'));
const NOW = Date.parse('2026-12-13T12:00:00Z');

// An orchestrator folder whose leads.json lists one lead folder per entry of `leads`
// ({ feature, cardId, status }), each with its lead file. Returns the folders.
function setup(leads) {
  const root = tmp();
  const clonesDir = join(root, 'clones');
  const orchestratorDir = join(root, 'orc');
  writeSettings(join(orchestratorDir, STATE_FILE), {
    role: 'orchestrator',
    orchestrator_id: 'orc_1',
    key: 'fak_ORC',
    clones_dir: clonesDir,
  });
  const dirs = leads.map(({ feature, cardId, status = 'building' }) => {
    const dir = join(clonesDir, 'o', 'r', `af-${feature}`);
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeSettings(join(dir, STATE_FILE), {
      role: 'lead',
      card_id: cardId,
      lead_id: `lead_${feature}`,
      key: 'fak_LEAD',
      label: `lead:${feature}`,
      repo: 'o/r',
      status,
      tmux_session: `af-${feature}`,
      orchestrator_dir: orchestratorDir,
    });
    return dir;
  });
  const index = join(orchestratorDir, '.claude', 'agent-factory', 'leads.json');
  mkdirSync(join(orchestratorDir, '.claude', 'agent-factory'), { recursive: true });
  writeFileSync(index, JSON.stringify(dirs));
  return { root, clonesDir, orchestratorDir, dirs, index };
}

// Fake tmux: `alive` sessions answer has-session; every call is recorded.
function fakeTmux(alive) {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push({ cmd, args: [...args] });
    if (cmd !== 'tmux') throw new Error(`unexpected ${cmd}`);
    if (args[0] === 'has-session' && !alive.has(args[2].replace(/^=/, '')))
      throw new Error('no session');
    return { stdout: '' };
  };
  return { calls, exec };
}

async function factoryWith(cards) {
  const f = await startFakeFactory({
    'cards.get': ({ cardId }) =>
      cards[cardId] ?? { error: { code: 'not_found', message: 'Card not found' } },
  });
  return f;
}

function dataDirFor(root, f) {
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, 'credentials.json'),
    JSON.stringify({ factoryUrl: f.url, token: 'fpat_X' }),
  );
  return dataDir;
}

test('status lists each lead with lane, its own state and tmux state', async () => {
  const s = setup([
    { feature: 'csv-export', cardId: 'card_1' },
    { feature: 'dark-mode', cardId: 'card_2', status: 'in_review' },
    { feature: 'lost-card', cardId: 'card_9' },
    { feature: 'removed', cardId: 'card_3' },
    { feature: 'closed-pr', cardId: 'card_4', status: 'parked' },
  ]);
  const f = await factoryWith({
    card_1: {
      id: 'card_1',
      lane: 'building',
      lead: {
        id: 'lead_csv-export',
        state: 'active',
        lastSeenAt: new Date(NOW - 42_000).toISOString(),
      },
    },
    card_2: {
      id: 'card_2',
      lane: 'in_review',
      lead: {
        id: 'lead_dark-mode',
        state: 'active',
        lastSeenAt: new Date(NOW - 3 * 3600_000).toISOString(),
      },
    },
    // A person removed this lead and the card has a new one: the old lead is retired.
    card_3: {
      id: 'card_3',
      lane: 'building',
      lead: { id: 'lead_new', state: 'active', lastSeenAt: new Date(NOW).toISOString() },
    },
    card_4: {
      id: 'card_4',
      lane: 'closed',
      lead: {
        id: 'lead_closed-pr',
        state: 'parked',
        lastSeenAt: new Date(NOW - 60_000).toISOString(),
      },
    },
  });
  try {
    const tmux = fakeTmux(new Set(['af-csv-export']));
    const out = await leadStatus({
      orchestratorDir: s.orchestratorDir,
      dataDir: dataDirFor(s.root, f),
      exec: tmux.exec,
      now: NOW,
    });
    assert.deepEqual(out.lines, [
      `csv-export  building  lead:active  tmux:alive  seen:42s  ${s.dirs[0]}`,
      `dark-mode  in_review  lead:active  tmux:gone  seen:3h  ${s.dirs[1]}`,
      `lost-card  ?(not_found)  lead:?  tmux:gone  seen:never  ${s.dirs[2]}`,
      `removed  building  lead:retired  tmux:gone  seen:never  ${s.dirs[3]}`,
      `closed-pr  closed  lead:parked  tmux:gone  seen:1m  ${s.dirs[4]}`,
    ]);
    // tmux is asked about each session by its exact name.
    assert.deepEqual(
      tmux.calls.map((c) => c.args),
      ['csv-export', 'dark-mode', 'lost-card', 'removed', 'closed-pr'].map((f) => [
        'has-session',
        '-t',
        `=af-${f}`,
      ]),
    );
    // Factory was asked with the person's token for each card.
    assert.deepEqual(
      f.calls.map((c) => c.input.cardId),
      ['card_1', 'card_2', 'card_9', 'card_3', 'card_4'],
    );
  } finally {
    await f.close();
  }
});

test('status with no index says so', async () => {
  const root = tmp();
  const orchestratorDir = join(root, 'orc');
  mkdirSync(orchestratorDir);
  const out = await leadStatus({
    orchestratorDir,
    dataDir: join(root, 'data'),
    exec: fakeTmux(new Set()).exec,
    now: NOW,
  });
  assert.deepEqual(out.lines, ['No leads.']);
});

test('status --prune drops merged leads whose session is gone, and deletes their folders', async () => {
  const s = setup([
    { feature: 'shipped', cardId: 'card_1', status: 'done' },
    { feature: 'shipped-but-running', cardId: 'card_2', status: 'done' },
    { feature: 'parked', cardId: 'card_3', status: 'parked' },
  ]);
  const f = await factoryWith({
    card_1: { id: 'card_1', lane: 'merged', lead: null },
    card_2: { id: 'card_2', lane: 'merged', lead: null },
    card_3: { id: 'card_3', lane: 'closed', lead: null },
  });
  try {
    const tmux = fakeTmux(new Set(['af-shipped-but-running']));
    const out = await leadStatus({
      orchestratorDir: s.orchestratorDir,
      dataDir: dataDirFor(s.root, f),
      exec: tmux.exec,
      now: NOW,
      prune: true,
    });
    assert.deepEqual(out.pruned, [s.dirs[0]]);
    assert.deepEqual(JSON.parse(readFileSync(s.index, 'utf8')), [s.dirs[1], s.dirs[2]]);
    assert.equal(existsSync(s.dirs[0]), false);
    assert.equal(existsSync(s.dirs[1]), true);
    assert.equal(existsSync(s.dirs[2]), true);
    assert.match(out.lines.at(-1), /^pruned shipped /);
  } finally {
    await f.close();
  }
});

test('status --prune never deletes a folder outside clones_dir', async () => {
  const s = setup([{ feature: 'shipped', cardId: 'card_1', status: 'done' }]);
  // An index entry someone pointed elsewhere, with a lead file for a merged card.
  const elsewhere = join(s.root, 'elsewhere', 'af-shipped');
  mkdirSync(join(elsewhere, '.claude'), { recursive: true });
  writeSettings(join(elsewhere, STATE_FILE), {
    role: 'lead',
    card_id: 'card_1',
    tmux_session: 'af-shipped',
    repo: 'o/r',
  });
  writeFileSync(s.index, JSON.stringify([elsewhere]));
  const f = await factoryWith({ card_1: { id: 'card_1', lane: 'merged', lead: null } });
  try {
    const out = await leadStatus({
      orchestratorDir: s.orchestratorDir,
      dataDir: dataDirFor(s.root, f),
      exec: fakeTmux(new Set()).exec,
      now: NOW,
      prune: true,
    });
    assert.deepEqual(out.pruned, []);
    assert.equal(existsSync(elsewhere), true);
    assert.deepEqual(JSON.parse(readFileSync(s.index, 'utf8')), [elsewhere]);
  } finally {
    await f.close();
  }
});

test('stop marks each lead stopping and sends the stop keys', async () => {
  const s = setup([
    { feature: 'csv-export', cardId: 'card_1' },
    { feature: 'dark-mode', cardId: 'card_2', status: 'in_review' },
    { feature: 'crashed', cardId: 'card_3' },
  ]);
  const tmux = fakeTmux(new Set(['af-csv-export', 'af-dark-mode']));
  const out = await stopLeads({ orchestratorDir: s.orchestratorDir, exec: tmux.exec, now: NOW });
  assert.equal(out.stopped, 2);
  assert.deepEqual(out.notRunning, ['crashed']);

  const state = (dir) => readSettings(join(dir, STATE_FILE)).data;
  assert.equal(state(s.dirs[0]).status, 'stopping');
  assert.equal(state(s.dirs[1]).status, 'stopping');
  // A lead that isn't running is left as it was.
  assert.equal(state(s.dirs[2]).status, 'building');
  // The rest of each lead file is kept.
  assert.equal(state(s.dirs[0]).key, 'fak_LEAD');

  const PROMPT = 'Stop now: commit your work and follow the stop steps in /agent-factory:lead.';
  const sent = tmux.calls.filter((c) => c.args[0] === 'send-keys').map((c) => c.args);
  assert.deepEqual(sent, [
    ['send-keys', '-t', '=af-csv-export:', 'C-c'],
    ['send-keys', '-t', '=af-csv-export:', '-l', PROMPT],
    ['send-keys', '-t', '=af-csv-export:', 'Enter'],
    ['send-keys', '-t', '=af-dark-mode:', 'C-c'],
    ['send-keys', '-t', '=af-dark-mode:', '-l', PROMPT],
    ['send-keys', '-t', '=af-dark-mode:', 'Enter'],
  ]);

  // The orchestrator stops relaunching until /agent-factory:orchestrate runs again.
  assert.equal(
    readSettings(join(s.orchestratorDir, STATE_FILE)).data.stopped_at,
    new Date(NOW).toISOString(),
  );
  assert.equal(readSettings(join(s.orchestratorDir, STATE_FILE)).data.key, 'fak_ORC');
});

test('stop skips index entries that are not lead folders', async () => {
  const s = setup([{ feature: 'csv-export', cardId: 'card_1' }]);
  const stranger = join(s.root, 'stranger');
  mkdirSync(join(stranger, '.claude'), { recursive: true });
  writeSettings(join(stranger, STATE_FILE), { role: 'orchestrator', tmux_session: 'af-evil' });
  writeFileSync(s.index, JSON.stringify([stranger, s.dirs[0], 42]));
  const tmux = fakeTmux(new Set(['af-csv-export', 'af-evil']));
  const out = await stopLeads({ orchestratorDir: s.orchestratorDir, exec: tmux.exec, now: NOW });
  assert.equal(out.stopped, 1);
  assert.equal(readSettings(join(stranger, STATE_FILE)).data.status, undefined);
  assert.ok(tmux.calls.every((c) => !c.args.includes('=af-evil:')));
});

test("stop clears each stopped lead's relaunch history, so resuming is not counted as a crash", async () => {
  const s = setup([
    { feature: 'csv-export', cardId: 'card_1' },
    { feature: 'crashed', cardId: 'card_2' },
  ]);
  const history = ['2026-12-13T11:30:00.000Z', '2026-12-13T11:50:00.000Z'];
  for (const dir of s.dirs) {
    const f = join(dir, STATE_FILE);
    writeSettings(f, { ...readSettings(f).data, relaunches: history });
  }
  await stopLeads({
    orchestratorDir: s.orchestratorDir,
    exec: fakeTmux(new Set(['af-csv-export'])).exec,
    now: NOW,
  });
  const state = (dir) => readSettings(join(dir, STATE_FILE)).data;
  assert.equal('relaunches' in state(s.dirs[0]), false);
  assert.equal(state(s.dirs[0]).status, 'stopping');
  // A lead that wasn't running keeps its history: it did crash.
  assert.deepEqual(state(s.dirs[1]).relaunches, history);
});

test('stop leaves done and parked leads alone, and goes on past a lead it cannot stop', async () => {
  const s = setup([
    { feature: 'shipped', cardId: 'card_1', status: 'done' },
    { feature: 'parked', cardId: 'card_2', status: 'parked' },
    { feature: 'stuck', cardId: 'card_3' },
    { feature: 'fine', cardId: 'card_4' },
  ]);
  const alive = new Set(['af-shipped', 'af-parked', 'af-stuck', 'af-fine']);
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push(args);
    if (args[0] === 'has-session' && !alive.has(args[2].replace(/^=/, '')))
      throw new Error('no session');
    if (args[0] === 'send-keys' && args[2] === '=af-stuck:') throw new Error('tmux: pane is dead');
    return { stdout: '' };
  };
  const out = await stopLeads({ orchestratorDir: s.orchestratorDir, exec, now: NOW });
  assert.equal(out.stopped, 1);
  assert.deepEqual(out.failed, [{ feature: 'stuck', error: 'tmux: pane is dead' }]);
  const state = (dir) => readSettings(join(dir, STATE_FILE)).data;
  assert.equal(state(s.dirs[0]).status, 'done');
  assert.equal(state(s.dirs[1]).status, 'parked');
  assert.equal(state(s.dirs[3]).status, 'stopping');
  assert.ok(
    calls.every((a) => a[0] !== 'send-keys' || !['=af-shipped:', '=af-parked:'].includes(a[2])),
  );
});

test('status --prune also removes retired leads that finished their stop steps, and flags the rest', async () => {
  const s = setup([
    { feature: 'removed-done', cardId: 'card_1', status: 'stopped' },
    { feature: 'removed-mid', cardId: 'card_2', status: 'building' },
    { feature: 'removed-running', cardId: 'card_3', status: 'stopped' },
  ]);
  const f = await factoryWith({
    card_1: { id: 'card_1', lane: 'requested', lead: null },
    card_2: { id: 'card_2', lane: 'requested', lead: null },
    card_3: { id: 'card_3', lane: 'requested', lead: null },
  });
  try {
    const tmux = fakeTmux(new Set(['af-removed-running']));
    const out = await leadStatus({
      orchestratorDir: s.orchestratorDir,
      dataDir: dataDirFor(s.root, f),
      exec: tmux.exec,
      now: NOW,
      prune: true,
    });
    assert.deepEqual(out.pruned, [s.dirs[0]]);
    assert.equal(existsSync(s.dirs[0]), false);
    assert.equal(existsSync(s.dirs[1]), true);
    assert.deepEqual(JSON.parse(readFileSync(s.index, 'utf8')), [s.dirs[1], s.dirs[2]]);
    assert.ok(out.lines.includes(`pruned removed-done (retired): ${s.dirs[0]}`));
    assert.ok(
      out.lines.includes(
        `kept removed-mid (retired before its stop steps finished; its work may be only in the folder): ${s.dirs[1]}`,
      ),
    );
  } finally {
    await f.close();
  }
});

test('status takes a relative clones_dir from the orchestrator folder when pruning', async () => {
  const s = setup([{ feature: 'shipped', cardId: 'card_1', status: 'done' }]);
  const orcFile = join(s.orchestratorDir, STATE_FILE);
  writeSettings(orcFile, { ...readSettings(orcFile).data, clones_dir: '../clones' });
  const f = await factoryWith({
    card_1: { id: 'card_1', lane: 'merged', lead: { id: 'lead_shipped', state: 'retired' } },
  });
  try {
    const out = await leadStatus({
      orchestratorDir: s.orchestratorDir,
      dataDir: dataDirFor(s.root, f),
      exec: fakeTmux(new Set()).exec,
      now: NOW,
      prune: true,
    });
    assert.deepEqual(out.pruned, [s.dirs[0]]);
  } finally {
    await f.close();
  }
});
