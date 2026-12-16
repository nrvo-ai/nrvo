import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { STATE_FILE } from '../scripts/lib/agent.mjs';
import { reconcileNeeded } from '../scripts/lib/reconcile-check.mjs';
import { writeSettings } from '../scripts/lib/settings.mjs';
import { startFakeFactory } from './fake-factory.mjs';
import { tempDir } from './tmp.mjs';

const NOW = Date.parse('2026-12-13T12:00:00Z');
const MIN = 60_000;
const ago = (ms) => new Date(NOW - ms).toISOString();

// An orchestrator folder with one lead per entry of `leads` ({ feature, cardId, leadId }), a fake
// Factory answering cards.get from `cards` and cards.list from `lists`, and a fake tmux where
// `alive` sessions exist.
async function setup({ leads = [], cards = {}, lists = {}, alive = [], orc = {} } = {}) {
  const root = realpathSync(tempDir('af-rc-'));
  const orchestratorDir = join(root, 'orc');
  const orcData = {
    role: 'orchestrator',
    orchestrator_id: 'orc_1',
    key: 'fak_o',
    team_id: 'team_1',
    max_leads: 2,
    clones_dir: join(root, 'clones'),
    ...orc,
  };
  writeSettings(join(orchestratorDir, STATE_FILE), orcData);
  const dirs = leads.map(({ feature, cardId, leadId }) => {
    const dir = join(root, 'clones', 'o', 'r', `af-${feature}`);
    writeSettings(join(dir, STATE_FILE), {
      role: 'lead',
      card_id: cardId,
      lead_id: leadId,
      key: 'fak_l',
      repo: 'o/r',
      tmux_session: `af-${feature}`,
    });
    return dir;
  });
  mkdirSync(join(orchestratorDir, '.claude', 'agent-factory'), { recursive: true });
  writeFileSync(
    join(orchestratorDir, '.claude', 'agent-factory', 'leads.json'),
    JSON.stringify(dirs),
  );
  const f = await startFakeFactory({
    'cards.get': ({ cardId }) => cards[cardId] ?? { error: { code: 'not_found', message: 'Card' } },
    'cards.list': ({ lanes }) => lists[lanes[0]] ?? [],
  });
  const exec = async (cmd, args) => {
    if (cmd !== 'tmux' || args[0] !== 'has-session')
      throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
    if (!alive.includes(args[2].replace(/^=/, ''))) throw new Error('no session');
    return { stdout: '' };
  };
  const home = join(root, 'home');
  mkdirSync(home);
  const check = (extra = {}) =>
    reconcileNeeded({
      ...extra,
      orchestratorDir,
      orc: orcData,
      creds: { factoryUrl: f.url, token: 'tok' },
      exec,
      now: NOW,
      home,
      claudeConfigDir: null,
    });
  return { f, check, home, dirs };
}

const lead = (feature, n) => ({ feature, cardId: `card_${n}`, leadId: `lead_${n}` });

test('no reconcile when every lead runs, nothing waits and nothing is stranded', async () => {
  const s = await setup({
    leads: [lead('a', 1)],
    alive: ['af-a'],
    lists: {
      starting: [
        { id: 'card_5', leadId: 'lead_5', updatedAt: ago(60 * MIN) },
        { id: 'card_6', leadId: null, updatedAt: ago(5 * MIN) },
      ],
    },
  });
  try {
    assert.equal(await s.check(), null);
  } finally {
    await s.f.close();
  }
});

test('reconcile when a lead whose card still has it active lost its tmux session', async () => {
  const s = await setup({
    leads: [lead('a', 1)],
    cards: { card_1: { id: 'card_1', lane: 'building', lead: { id: 'lead_1', state: 'active' } } },
  });
  try {
    assert.match(await s.check(), /lead/);
  } finally {
    await s.f.close();
  }
});

test('a lead the caller holds back (crashed twice, relaunch failing) is not a reason', async () => {
  const s = await setup({
    leads: [lead('a', 1)],
    cards: { card_1: { id: 'card_1', lane: 'building', lead: { id: 'lead_1', state: 'active' } } },
  });
  try {
    assert.equal(await s.check({ skip: (dir) => dir === s.dirs[0] }), null);
  } finally {
    await s.f.close();
  }
});

test('no reconcile for a parked, retired or replaced lead with no session', async () => {
  for (const card of [
    { id: 'card_1', lane: 'closed', lead: { id: 'lead_1', state: 'parked' } },
    { id: 'card_1', lane: 'merged', lead: { id: 'lead_1', state: 'retired' } },
    { id: 'card_1', lane: 'building', lead: { id: 'lead_9', state: 'active' } },
    { id: 'card_1', lane: 'requested', lead: null },
  ]) {
    const s = await setup({ leads: [lead('a', 1)], cards: { card_1: card } });
    try {
      assert.equal(await s.check(), null, JSON.stringify(card));
    } finally {
      await s.f.close();
    }
  }
});

test('reconcile for a waiting request only while running leads are below max_leads', async () => {
  const requested = [{ id: 'card_7', lane: 'requested', held: false }];
  const below = await setup({ leads: [lead('a', 1)], alive: ['af-a'], lists: { requested } });
  try {
    assert.match(await below.check(), /request/);
  } finally {
    await below.f.close();
  }
  const full = await setup({
    leads: [lead('a', 1), lead('b', 2)],
    alive: ['af-a', 'af-b'],
    lists: { requested },
  });
  try {
    assert.equal(await full.check(), null);
  } finally {
    await full.f.close();
  }
  // A request held for a person's approval isn't one the orchestrator can take.
  const held = await setup({
    lists: { requested: [{ id: 'card_8', lane: 'requested', held: true }] },
  });
  try {
    assert.equal(await held.check(), null);
  } finally {
    await held.f.close();
  }
});

test('reconcile for a card stranded in starting with no lead for more than 10 minutes', async () => {
  const s = await setup({
    lists: { starting: [{ id: 'card_5', leadId: null, updatedAt: ago(11 * MIN) }] },
  });
  try {
    assert.match(await s.check(), /strand/);
  } finally {
    await s.f.close();
  }
});

test('no reconcile after /agent-factory:stop', async () => {
  const s = await setup({
    orc: { stopped_at: ago(MIN) },
    leads: [lead('a', 1)],
    cards: { card_1: { id: 'card_1', lane: 'building', lead: { id: 'lead_1', state: 'active' } } },
    lists: { requested: [{ id: 'card_7', held: false }] },
  });
  try {
    assert.equal(await s.check(), null);
    assert.deepEqual(s.f.calls, []);
  } finally {
    await s.f.close();
  }
});

test('a lead waiting for trust wakes the orchestrator only once its folder is trusted', async () => {
  const card = {
    id: 'card_1',
    lane: 'blocked',
    blockedReason: 'trust needed: run `claude` once in /x, accept, then /exit',
    lead: { id: 'lead_1', state: 'active' },
  };
  const s = await setup({ leads: [lead('a', 1)], cards: { card_1: card } });
  try {
    assert.equal(await s.check(), null);
    writeFileSync(
      join(s.home, '.claude.json'),
      JSON.stringify({ projects: { [s.dirs[0]]: { hasTrustDialogAccepted: true } } }),
    );
    assert.match(await s.check(), /lead/);
  } finally {
    await s.f.close();
  }
});
