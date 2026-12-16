import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runLoop } from '../scripts/lib/orchestrator-loop.mjs';
import { FactoryError } from '../scripts/lib/rpc.mjs';

const KEY = 'orc-key-123456';
const TOKEN = 'tok-abcdef';

// A loop harness: `waits` is the list of inbox.wait answers (arrays, or errors to throw); after
// the last one the loop is aborted. Time moves by `step` ms on each sleep and each wait.
function harness({ waits, handle, reconcileReason = async () => null, onCall } = {}) {
  const controller = new AbortController();
  let clock = 0;
  const calls = [];
  const printed = [];
  const handled = [];
  const reconciles = [];
  const sleeps = [];
  let w = 0;
  const ctx = {
    orc: () => ({ role: 'orchestrator', orchestrator_id: 'o1', team_id: 't1', max_leads: 3 }),
    secrets: () => [KEY, TOKEN],
    call: async (op, input) => {
      calls.push({ op, input });
      if (onCall) {
        const r = await onCall(op, input);
        if (r !== undefined) return r;
      }
      if (op === 'inbox.wait') {
        clock += 1000;
        if (w >= waits.length) {
          controller.abort();
          return [];
        }
        const next = waits[w++];
        if (next instanceof Error) throw next;
        return next;
      }
      return {};
    },
    print: (l) => printed.push(l),
    now: () => clock,
  };
  const deps = {
    ctx,
    signal: controller.signal,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    needsReconcile: reconcileReason,
    handle: async (c, m) => {
      handled.push(m.id);
      if (handle) await handle(c, m);
    },
    reconcileImpl: async () => {
      reconciles.push(clock);
    },
    heartbeatMs: 5,
  };
  return {
    deps,
    calls,
    printed,
    handled,
    reconciles,
    sleeps,
    controller,
    advance: (ms) => (clock += ms),
  };
}

const m = (id) => ({ id, kind: 'new_request', cardId: `c-${id}`, url: 'https://x/1' });
const acks = (calls) => calls.filter((c) => c.op === 'inbox.ack').map((c) => c.input.messageId);

test('handles and acks every message a wait returns', async () => {
  const h = harness({ waits: [[m('a'), m('b')], [m('c')]] });
  assert.equal(await runLoop(h.deps), 0);
  assert.deepEqual(h.handled, ['a', 'b', 'c']);
  assert.deepEqual(acks(h.calls), ['a', 'b', 'c']);
  assert.deepEqual(h.calls[0], { op: 'inbox.wait', input: { waitSec: 55 } });
});

test('a message that fails is not acked and the loop goes on', async () => {
  const h = harness({
    waits: [[m('a'), m('b')], [m('a')]],
    handle: async (_c, msg) => {
      if (msg.id === 'a' && h.handled.length === 1) throw new Error('boom');
    },
  });
  assert.equal(await runLoop(h.deps), 0);
  assert.deepEqual(acks(h.calls), ['b', 'a']);
  assert.ok(h.printed.some((l) => l.includes('boom')));
  // inbox.wait answers at once while a message is unacked: the loop pauses instead of spinning.
  assert.ok(h.sleeps.some((ms) => ms >= 10_000));
});

test('reconciles at start, every 30 minutes and when asked', async () => {
  let asked = 0;
  const h = harness({
    waits: [[], [], [], []],
    reconcileReason: async () => (++asked === 2 ? 'a lead to restart' : null),
  });
  h.deps.sleep = async (ms) => h.advance(ms);
  const realCall = h.deps.ctx.call;
  h.deps.ctx.call = async (op, input) => {
    if (op === 'inbox.wait') h.advance(16 * 60_000);
    return realCall(op, input);
  };
  assert.equal(await runLoop(h.deps), 0);
  assert.equal(h.reconciles[0], 0);
  assert.ok(h.reconciles.length >= 3, `reconciles: ${h.reconciles}`);
  assert.ok(h.printed.some((l) => l.includes('a lead to restart')));
});

test('not_found from inbox.wait exits 3', async () => {
  const h = harness({ waits: [new FactoryError('not_found', 'Orchestrator not found')] });
  assert.equal(await runLoop(h.deps), 3);
  assert.ok(h.printed.some((l) => /replaced or retired/.test(l)));
});

test('not_found from cards.move while handling does not', async () => {
  const h = harness({
    waits: [[m('a')]],
    handle: async () => {
      throw new FactoryError('not_found', 'Card not found');
    },
  });
  assert.equal(await runLoop(h.deps), 0);
});

test('unauthenticated exits 4 and says to run login', async () => {
  const h = harness({ waits: [new FactoryError('unauthenticated', 'bad token')] });
  assert.equal(await runLoop(h.deps), 4);
  assert.ok(h.printed.some((l) => l.includes('factory.mjs login')));
});

test('backs off and reports Factory unreachable after 3 failures, then recovery once', async () => {
  const down = () => new FactoryError('unavailable', 'Cannot reach Factory (network error)');
  const h = harness({ waits: [down(), down(), down(), down(), [], []] });
  assert.equal(await runLoop(h.deps), 0);
  assert.deepEqual(h.sleeps.slice(0, 4), [5000, 10000, 20000, 40000]);
  assert.equal(h.printed.filter((l) => /cannot reach Factory/i.test(l)).length, 1);
  assert.equal(h.printed.filter((l) => /reached Factory again/i.test(l)).length, 1);
});

test('an abort finishes the current message and exits 0', async () => {
  const h = harness({
    waits: [[m('a'), m('b')]],
    handle: async (_c, msg) => {
      if (msg.id === 'a') h.controller.abort();
    },
  });
  assert.equal(await runLoop(h.deps), 0);
  assert.deepEqual(h.handled, ['a']);
  assert.deepEqual(acks(h.calls), ['a']);
});

test('sends a heartbeat while a long launch runs', async () => {
  const h = harness({
    waits: [[m('a')]],
    handle: () => new Promise((r) => setTimeout(r, 40)),
  });
  assert.equal(await runLoop(h.deps), 0);
  assert.ok(h.calls.some((c) => c.op === 'orchestrator.heartbeat'));
});

test('no printed line contains the key or the token', async () => {
  const h = harness({
    waits: [[m('a')], new FactoryError('unavailable', `echo ${KEY} ${TOKEN}`)],
    handle: async () => {
      throw new Error(`failed with ${KEY} and ${TOKEN}`);
    },
  });
  await runLoop(h.deps);
  assert.ok(h.printed.length > 0);
  for (const l of h.printed) assert.ok(!l.includes(KEY) && !l.includes(TOKEN), l);
});

test('a heartbeat answering not_found during a long turn exits 3 after the message', async () => {
  const h = harness({
    waits: [[m('a'), m('b')]],
    handle: () => new Promise((r) => setTimeout(r, 40)),
    onCall: async (op) => {
      if (op === 'orchestrator.heartbeat')
        throw new FactoryError('not_found', 'Orchestrator not found');
    },
  });
  assert.equal(await runLoop(h.deps), 3);
  assert.deepEqual(h.handled, ['a']);
  assert.ok(h.printed.some((l) => /replaced or retired/.test(l)));
  assert.ok(!h.printed.some((l) => /will retry/.test(l)));
});

test('a heartbeat call that throws synchronously does not crash the program', async () => {
  const h = harness({
    waits: [[m('a')]],
    handle: () => new Promise((r) => setTimeout(r, 40)),
  });
  const call = h.deps.ctx.call;
  h.deps.ctx.call = (op, input, opts) => {
    if (op === 'orchestrator.heartbeat') throw new Error('state file malformed');
    return call(op, input, opts);
  };
  assert.equal(await runLoop(h.deps), 0);
  assert.deepEqual(acks(h.calls), ['a']);
});
