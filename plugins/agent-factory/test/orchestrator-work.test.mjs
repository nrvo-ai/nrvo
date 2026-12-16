import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  handleMessage,
  parseStatusLine,
  reconcile,
  runningLeads,
} from '../scripts/lib/orchestrator-work.mjs';
import { FactoryError } from '../scripts/lib/rpc.mjs';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
const line = (feature, lane, lead, tmux, dir = `/c/o/r/af-${feature}`) =>
  `${feature}  ${lane}  lead:${lead}  tmux:${tmux}  seen:1m  ${dir}`;

// A fake context: records Factory calls, launches, relaunches and printed lines.
function fakeCtx({
  orc = {},
  statusLines = ['No leads.'],
  pruned = [],
  cards = {},
  lists = {},
  claim,
  launch,
  relaunch,
} = {}) {
  const calls = [];
  const printed = [];
  const launched = [];
  const relaunched = [];
  const ctx = {
    orc: () => ({
      role: 'orchestrator',
      orchestrator_id: 'o1',
      team_id: 't1',
      max_leads: 3,
      host: 'box',
      ...orc,
    }),
    call: async (op, input) => {
      calls.push({ op, input });
      if (op === 'cards.claim') {
        if (claim) return claim(input);
        return {
          id: input.cardId,
          title: cards[input.cardId]?.title ?? 'A card',
          lane: 'starting',
        };
      }
      return {};
    },
    personRpc: async (op, input) => {
      calls.push({ op, input });
      if (op === 'cards.list') return lists[input.lanes[0]] ?? [];
      if (op === 'cards.get') return cards[input.cardId];
      return {};
    },
    launch: async (cardId, feature) => {
      launched.push({ cardId, feature });
      if (launch) return launch(cardId, feature);
      return {
        leadId: 'l1',
        label: `lead:${feature}`,
        worktree: '/w',
        tmuxSession: `af-${feature}`,
      };
    },
    relaunch: async (dir) => {
      relaunched.push(dir);
      return relaunch ? relaunch(dir) : { relaunched: true, tmuxSession: 'af-x' };
    },
    // Like the real status: a lead this test launched shows as running.
    status: async () => ({
      lines: [
        ...statusLines,
        ...launched.map((l) => line(l.feature, 'starting', 'active', 'alive')),
      ],
      pruned,
    }),
    print: (l) => printed.push(l),
    now: () => NOW,
  };
  return { ctx, calls, printed, launched, relaunched };
}

const msg = (kind, extra = {}) => ({
  id: 'm1',
  kind,
  cardId: 'c1',
  repoFullName: 'o/r',
  number: 7,
  url: 'https://github.com/o/r/issues/7',
  authorLogin: 'pat',
  authorAssociation: 'MEMBER',
  body: 'please',
  createdAt: ago(1),
  ...extra,
});
const ops = (calls) => calls.map((c) => c.op);

test('parseStatusLine reads a status line', () => {
  assert.deepEqual(parseStatusLine(line('feat', 'building', 'active', 'alive')), {
    feature: 'feat',
    lane: 'building',
    lead: 'active',
    tmux: 'alive',
    dir: '/c/o/r/af-feat',
  });
  assert.equal(parseStatusLine('No leads.'), null);
  assert.equal(
    runningLeads([
      line('a', 'building', 'active', 'alive'),
      line('b', 'blocked', 'active', 'gone'),
    ]),
    1,
  );
});

test('new_request claims, names, launches and prints the tmux session', async () => {
  const f = fakeCtx({ cards: { c1: { title: 'Add login page!' } } });
  await handleMessage(f.ctx, msg('new_request'));
  assert.deepEqual(f.calls[0], { op: 'cards.claim', input: { cardId: 'c1' } });
  assert.deepEqual(f.launched, [{ cardId: 'c1', feature: 'add-login-page' }]);
  assert.ok(f.printed.some((l) => l.includes('af-add-login-page')));
});

test('new_request when stopped leaves the card', async () => {
  const f = fakeCtx({ orc: { stopped_at: ago(5) } });
  await handleMessage(f.ctx, msg('new_request'));
  assert.deepEqual(ops(f.calls), []);
  assert.equal(f.launched.length, 0);
});

test('new_request for a fork prints the url and claims nothing', async () => {
  const f = fakeCtx();
  await handleMessage(f.ctx, msg('new_request', { cardId: null, body: '[fork] @agent please' }));
  assert.deepEqual(ops(f.calls), []);
  assert.ok(
    f.printed.some((l) => l.includes('https://github.com/o/r/issues/7') && /fork/i.test(l)),
  );
});

test('new_request at max_leads leaves the card', async () => {
  const alive = ['a', 'b', 'c'].map((x) => line(x, 'building', 'active', 'alive'));
  const f = fakeCtx({ statusLines: alive });
  await handleMessage(f.ctx, msg('new_request'));
  assert.deepEqual(ops(f.calls), []);
});

test('a claim conflict skips the card', async () => {
  const f = fakeCtx({
    claim: () => {
      throw new FactoryError('conflict', 'taken');
    },
  });
  await handleMessage(f.ctx, msg('new_request'));
  assert.equal(f.launched.length, 0);
});

test('a launcher error that blocked the card is only printed', async () => {
  const f = fakeCtx({
    launch: () => {
      throw new Error(
        'trust needed: run `claude` once in /w, accept, then /exit (the card is now blocked)',
      );
    },
  });
  await handleMessage(f.ctx, msg('new_request'));
  assert.ok(!ops(f.calls).includes('cards.move'));
  assert.ok(f.printed.some((l) => l.includes('trust needed')));
});

test('any other launcher error moves the card to blocked with "launch failed: <message>"', async () => {
  const f = fakeCtx({
    launch: () => {
      throw new Error('The card has no usable repository: null');
    },
  });
  await handleMessage(f.ctx, msg('new_request'));
  const move = f.calls.find((c) => c.op === 'cards.move');
  assert.deepEqual(move.input, {
    cardId: 'c1',
    lane: 'blocked',
    reason: 'launch failed: The card has no usable repository: null',
  });
});

test('mention prints what and where; closed does nothing; an unknown kind prints kind and url', async () => {
  const f = fakeCtx();
  await handleMessage(f.ctx, msg('mention', { body: 'can you also fix the footer' }));
  assert.ok(f.printed.some((l) => l.includes('footer') && l.includes('issues/7')));
  const before = f.printed.length;
  await handleMessage(f.ctx, msg('closed'));
  assert.equal(f.printed.length, before);
  await handleMessage(f.ctx, msg('weird_kind'));
  assert.ok(f.printed.some((l) => l.includes('weird_kind') && l.includes('issues/7')));
  assert.deepEqual(ops(f.calls), []);
});

test('printed card titles and bodies are cleaned', async () => {
  const f = fakeCtx({ cards: { c1: { title: 'evil\x1b[2Jtitle' } } });
  f.ctx.call = async (op, input) => {
    f.calls.push({ op, input });
    return { id: 'c1', title: 'evil\x1b[2Jtitle', lane: 'starting' };
  };
  await handleMessage(f.ctx, msg('new_request'));
  await handleMessage(f.ctx, msg('mention', { body: 'x\x1b]0;pwned\x07y' }));
  // biome-ignore lint/suspicious/noControlCharactersInRegex: checking none got through
  assert.ok(f.printed.every((l) => !/[\u0000-\u001f\u007f-\u009f]/.test(l)));
});

test('reconcile prunes and prints kept lines', async () => {
  const f = fakeCtx({
    pruned: [],
    statusLines: ['kept old-feat (retired; its work may be only in /c/o/r/af-old-feat)'],
  });
  await reconcile(f.ctx);
  assert.ok(f.printed.some((l) => l.startsWith('kept old-feat')));
});

test('reconcile stops after pruning when stopped_at is set', async () => {
  const f = fakeCtx({
    orc: { stopped_at: ago(5) },
    statusLines: [line('a', 'building', 'active', 'gone')],
    lists: { requested: [{ id: 'c9', title: 'x', createdAt: ago(9) }] },
  });
  await reconcile(f.ctx);
  assert.equal(f.relaunched.length, 0);
  assert.ok(!ops(f.calls).includes('cards.list'));
});

test('reconcile relaunches active leads whose tmux is gone, never parked or retired ones', async () => {
  const f = fakeCtx({
    statusLines: [
      line('a', 'building', 'active', 'gone', '/c/o/r/af-a'),
      line('b', 'building', 'parked', 'gone'),
      line('c', 'building', 'retired', 'gone'),
      line('d', 'building', '?', 'gone'),
      line('e', 'building', 'active', 'alive'),
    ],
  });
  await reconcile(f.ctx);
  assert.deepEqual(f.relaunched, ['/c/o/r/af-a']);
});

test('crashed twice blocks the card unless it is already blocked', async () => {
  const f = fakeCtx({
    statusLines: [
      line('a', 'building', 'active', 'gone', '/c/o/r/af-a'),
      line('b', 'blocked', 'active', 'gone', '/c/o/r/af-b'),
    ],
    relaunch: (dir) =>
      dir.endsWith('af-a')
        ? { relaunched: false, crashedTwice: true, cardId: 'ca', lane: 'building' }
        : { relaunched: false, crashedTwice: true, cardId: 'cb', lane: 'blocked' },
  });
  await reconcile(f.ctx);
  const moves = f.calls.filter((c) => c.op === 'cards.move');
  assert.deepEqual(
    moves.map((m) => m.input),
    [{ cardId: 'ca', lane: 'blocked', reason: 'lead crashed twice; see box:/c/o/r/af-a' }],
  );
});

test('a stranded starting card is re-claimed when another orchestrator holds it, then launched', async () => {
  const f = fakeCtx({
    lists: {
      starting: [
        {
          id: 's1',
          title: 'Stranded one',
          leadId: null,
          orchestratorId: 'other',
          updatedAt: ago(20),
          createdAt: ago(30),
        },
        {
          id: 's2',
          title: 'Ours',
          leadId: null,
          orchestratorId: 'o1',
          updatedAt: ago(15),
          createdAt: ago(30),
        },
        {
          id: 's3',
          title: 'Too fresh',
          leadId: null,
          orchestratorId: 'o1',
          updatedAt: ago(2),
          createdAt: ago(3),
        },
        {
          id: 's4',
          title: 'Has a lead',
          leadId: 'l9',
          orchestratorId: 'o1',
          updatedAt: ago(60),
          createdAt: ago(90),
        },
      ],
    },
  });
  await reconcile(f.ctx);
  assert.deepEqual(
    f.calls.filter((c) => c.op === 'cards.claim').map((c) => c.input.cardId),
    ['s1'],
  );
  assert.deepEqual(
    f.launched.map((l) => l.cardId),
    ['s1', 's2'],
  );
});

test('waiting requested cards start oldest first, up to max_leads', async () => {
  const f = fakeCtx({
    orc: { max_leads: 2 },
    statusLines: [line('a', 'building', 'active', 'alive')],
    lists: {
      requested: [
        { id: 'r2', title: 'Second', createdAt: ago(5) },
        { id: 'r1', title: 'First', createdAt: ago(10) },
        { id: 'r3', title: 'Third', createdAt: ago(1) },
      ],
    },
  });
  await reconcile(f.ctx);
  assert.deepEqual(
    f.launched.map((l) => l.cardId),
    ['r1'],
  );
});

test('a launcher error ending "; the card is now blocked)" is only printed too', async () => {
  const f = fakeCtx({
    launch: () => {
      throw new Error('clone failed (launch failed: cloning; the card is now blocked)');
    },
  });
  await handleMessage(f.ctx, msg('new_request'));
  assert.ok(!ops(f.calls).includes('cards.move'));
});

test('a crashed-twice lead is not retried or reported again within the hour', async () => {
  let clock = NOW;
  const f = fakeCtx({
    statusLines: [line('a', 'building', 'active', 'gone', '/c/o/r/af-a')],
    relaunch: () => ({ relaunched: false, crashedTwice: true, cardId: 'ca', lane: 'building' }),
  });
  f.ctx.now = () => clock;
  await reconcile(f.ctx);
  clock += 5 * 60_000;
  await reconcile(f.ctx);
  assert.equal(f.relaunched.length, 1);
  assert.equal(f.printed.filter((l) => l.includes('crashed twice')).length, 1);
  assert.equal(f.ctx.held('/c/o/r/af-a'), true);
  clock += 61 * 60_000;
  assert.equal(f.ctx.held('/c/o/r/af-a'), false);
  await reconcile(f.ctx);
  assert.equal(f.relaunched.length, 2);
});

test('a relaunch that keeps failing is reported once per half hour', async () => {
  let clock = NOW;
  const f = fakeCtx({
    statusLines: [line('a', 'building', 'active', 'gone', '/c/o/r/af-a')],
    relaunch: () => {
      throw new Error('refusing a symlink');
    },
  });
  f.ctx.now = () => clock;
  await reconcile(f.ctx);
  clock += 60_000;
  await reconcile(f.ctx);
  assert.equal(f.printed.filter((l) => l.includes('could not restart')).length, 1);
});

test('one failing card move does not stop the rest of the reconcile', async () => {
  const f = fakeCtx({
    statusLines: [line('a', 'building', 'active', 'gone', '/c/o/r/af-a')],
    relaunch: () => ({ relaunched: false, crashedTwice: true, cardId: 'ca', lane: 'building' }),
    lists: { requested: [{ id: 'r1', title: 'Waiting', createdAt: ago(5) }] },
  });
  const call = f.ctx.call;
  f.ctx.call = async (op, input) => {
    if (op === 'cards.move') {
      f.calls.push({ op, input });
      throw new FactoryError('bad_request', 'no');
    }
    return call(op, input);
  };
  await reconcile(f.ctx);
  assert.deepEqual(
    f.launched.map((l) => l.cardId),
    ['r1'],
  );
  assert.ok(f.printed.some((l) => l.includes('bad_request')));
});

test('unauthenticated during the reconcile still ends it', async () => {
  const f = fakeCtx({ lists: { requested: [{ id: 'r1', title: 'Waiting', createdAt: ago(5) }] } });
  f.ctx.call = async () => {
    throw new FactoryError('unauthenticated', 'bad token');
  };
  await assert.rejects(reconcile(f.ctx), (e) => e.code === 'unauthenticated');
});
