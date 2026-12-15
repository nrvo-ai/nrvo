import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runMonitor } from '../scripts/inbox-monitor.mjs';
import { STATE_FILE } from '../scripts/lib/agent.mjs';
import { writeSettings } from '../scripts/lib/settings.mjs';
import { startFakeFactory } from './fake-factory.mjs';
import { tempDir } from './tmp.mjs';

const MIN = 60_000;

function msg(id, extra = {}) {
  return {
    id,
    kind: 'comment',
    cardId: 'card_1',
    repoFullName: 'acme/web',
    number: 42,
    url: 'https://github.com/acme/web/issues/42#c1',
    authorLogin: 'alice',
    authorAssociation: 'MEMBER',
    body: 'secret GitHub text',
    createdAt: '2026-12-13T00:00:00Z',
    ...extra,
  };
}

const lineFor = (m) =>
  `factory: ${m.kind} on ${m.repoFullName}#${m.number} (card ${m.cardId}, message ${m.id}). Read it, then acknowledge it.`;

// A session folder with a state file, a data folder with credentials, a fake clock and a
// recording sleep that advances the clock instead of waiting.
async function setup(
  role,
  handlers = {},
  { env = { AGENT_FACTORY_LEAD: '1' }, exec = noTmux } = {},
) {
  const f = await startFakeFactory({
    'orchestrator.heartbeat': () => ({ ok: true }),
    'leads.heartbeat': () => ({ ok: true }),
    'cards.list': () => [],
    ...handlers,
  });
  const cwd = tempDir('af-mon-');
  const dataDir = tempDir('af-mon-data-');
  if (role === 'orchestrator')
    writeSettings(join(cwd, STATE_FILE), { role, orchestrator_id: 'orc_1', key: 'fak_o' });
  if (role === 'lead')
    writeSettings(join(cwd, STATE_FILE), { role, lead_id: 'lead_1', key: 'fak_l' });
  writeFileSync(
    join(dataDir, 'credentials.json'),
    JSON.stringify({ factoryUrl: f.url, token: 'tok' }),
  );
  const clock = { t: 0 };
  const lines = [];
  const sleeps = [];
  const ac = new AbortController();
  const hooks = { onSleep: null };
  const run = () =>
    runMonitor({
      cwd,
      dataDir,
      out: (line) => lines.push(line),
      now: () => clock.t,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock.t += ms;
        hooks.onSleep?.(sleeps.length);
      },
      signal: ac.signal,
      env,
      exec,
    });
  return { f, cwd, dataDir, clock, lines, sleeps, ac, run, hooks };
}

// No tmux sessions at all.
async function noTmux() {
  throw new Error('no server running');
}

// An inbox.wait handler that plays `steps` in order (each: advance the clock, then return
// messages or an error), then stops the monitor.
function script(env, steps) {
  let i = 0;
  return () => {
    const step = steps[i++];
    if (!step) {
      env.ac.abort();
      return [];
    }
    env.clock.t += step.advance ?? 55_000;
    return step.error ? { error: step.error } : (step.messages ?? []);
  };
}

const waits = (f) => f.calls.filter((c) => c.op === 'inbox.wait');

test('stays silent without a lead or orchestrator file, and starts once one appears', async () => {
  const env = await setup(null);
  env.f.setHandler('inbox.wait', script(env, [{ messages: [msg('msg_1')] }]));
  env.hooks.onSleep = (n) => {
    // A few quiet polls, then /agent-factory:orchestrate writes the state file.
    if (n === 3)
      writeSettings(join(env.cwd, STATE_FILE), {
        role: 'orchestrator',
        orchestrator_id: 'orc_1',
        key: 'fak_o',
      });
    if (n > 3 && env.f.calls.length === 0) env.ac.abort();
  };
  try {
    assert.equal(await env.run(), 'aborted');
    assert.deepEqual(env.sleeps.slice(0, 3), [10_000, 10_000, 10_000]);
    assert.deepEqual(env.lines, [lineFor(msg('msg_1'))]);
    assert.equal(env.f.calls[0].op, 'orchestrator.heartbeat');
  } finally {
    await env.f.close();
  }
});

test('stays silent without credentials, and starts once the session hook saves them', async () => {
  const env = await setup('lead');
  const creds = readFileSync(join(env.dataDir, 'credentials.json'));
  rmSync(join(env.dataDir, 'credentials.json'));
  env.f.setHandler('inbox.wait', script(env, [{}]));
  env.hooks.onSleep = (n) => {
    if (n === 2) writeFileSync(join(env.dataDir, 'credentials.json'), creds);
    if (n > 5) env.ac.abort();
  };
  try {
    assert.equal(await env.run(), 'aborted');
    assert.deepEqual(env.lines, []);
    assert.deepEqual(env.sleeps.slice(0, 2), [10_000, 10_000]);
    assert.equal(env.f.calls.filter((c) => c.op === 'leads.heartbeat').length, 1);
  } finally {
    await env.f.close();
  }
});

test("a lead file acts only in the lead's own session (AGENT_FACTORY_LEAD=1)", async () => {
  // A person's own claude in a lead folder: no heartbeat, no inbox, nothing printed.
  for (const env of [{}, { AGENT_FACTORY_LEAD: '0' }]) {
    const mon = await setup('lead', {}, { env });
    mon.hooks.onSleep = (n) => n >= 3 && mon.ac.abort();
    try {
      assert.equal(await mon.run(), 'aborted');
      assert.deepEqual(mon.lines, []);
      assert.deepEqual(mon.f.calls, []);
    } finally {
      await mon.f.close();
    }
  }
  // The orchestrator needs no marker.
  const orc = await setup('orchestrator', {}, { env: {} });
  orc.f.setHandler('inbox.wait', script(orc, [{}]));
  try {
    await orc.run();
    assert.equal(orc.f.calls[0].op, 'orchestrator.heartbeat');
  } finally {
    await orc.f.close();
  }
});

test('re-reads its identity: a new registration is used from the next turn', async () => {
  const env = await setup('orchestrator');
  let n = 0;
  env.f.setHandler('inbox.wait', () => {
    n += 1;
    env.clock.t += 55_000;
    if (n === 2)
      writeSettings(join(env.cwd, STATE_FILE), {
        role: 'orchestrator',
        orchestrator_id: 'orc_2',
        key: 'fak_new',
      });
    if (n === 4) env.ac.abort();
    return [];
  });
  try {
    await env.run();
    assert.deepEqual(
      waits(env.f).map((c) => c.input.agent),
      [
        { orchestratorId: 'orc_1', key: 'fak_o' },
        { orchestratorId: 'orc_1', key: 'fak_o' },
        { orchestratorId: 'orc_2', key: 'fak_new' },
        { orchestratorId: 'orc_2', key: 'fak_new' },
      ],
    );
    // A new identity heartbeats at once.
    const beats = env.f.calls
      .filter((c) => c.op === 'orchestrator.heartbeat')
      .map((c) => c.input.orchestratorId);
    assert.deepEqual(beats, ['orc_1', 'orc_2']);
  } finally {
    await env.f.close();
  }
});

test('a replaced or retired orchestrator says so once, then waits for a new registration', async () => {
  const notice = 'factory: orchestrator replaced or retired; run /agent-factory:orchestrate';
  const env = await setup('orchestrator', {
    'orchestrator.heartbeat': ({ orchestratorId }) =>
      orchestratorId === 'orc_1'
        ? { error: { code: 'not_found', message: 'Orchestrator' } }
        : { ok: true },
  });
  env.f.setHandler('inbox.wait', script(env, [{}]));
  env.hooks.onSleep = (n) => {
    if (n === 4)
      writeSettings(join(env.cwd, STATE_FILE), {
        role: 'orchestrator',
        orchestrator_id: 'orc_2',
        key: 'fak_new',
      });
  };
  try {
    assert.equal(await env.run(), 'aborted');
    assert.deepEqual(env.lines, [notice]);
    // The old key was tried once; no inbox call was made with it.
    assert.equal(
      env.f.calls.filter(
        (c) => c.op === 'orchestrator.heartbeat' && c.input.orchestratorId === 'orc_1',
      ).length,
      1,
    );
    assert.deepEqual(
      waits(env.f).map((c) => c.input.agent.orchestratorId),
      ['orc_2', 'orc_2'],
    );
  } finally {
    await env.f.close();
  }
});

test('prints one line per message in the exact format', async () => {
  const env = await setup('lead');
  const a = msg('msg_1');
  const b = msg('msg_2', { kind: 'review', repoFullName: 'acme/api', number: 7, cardId: 'card_9' });
  env.f.setHandler('inbox.wait', script(env, [{ messages: [a, b] }]));
  try {
    assert.equal(await env.run(), 'aborted');
    assert.deepEqual(env.lines, [
      'factory: comment on acme/web#42 (card card_1, message msg_1). Read it, then acknowledge it.',
      'factory: review on acme/api#7 (card card_9, message msg_2). Read it, then acknowledge it.',
    ]);
    assert.deepEqual(waits(env.f)[0].input, {
      agent: { leadId: 'lead_1', key: 'fak_l' },
      waitSec: 55,
    });
    assert.equal(waits(env.f)[0].auth, 'Bearer tok');
    assert.ok(!env.lines.some((l) => l.includes('secret GitHub text')));
  } finally {
    await env.f.close();
  }
});

test('prints a message once, then nudges after 10 minutes', async () => {
  const env = await setup('lead');
  const a = msg('msg_1');
  env.f.setHandler(
    'inbox.wait',
    script(env, [
      { messages: [a] },
      { messages: [a] },
      { messages: [a] },
      { advance: 10 * MIN, messages: [a] },
      { messages: [a] },
    ]),
  );
  try {
    await env.run();
    assert.deepEqual(env.lines, [lineFor(a), lineFor(a)]);
  } finally {
    await env.f.close();
  }
});

test('sends a heartbeat every 60 seconds', async () => {
  const env = await setup('orchestrator');
  const beats = [];
  env.f.setHandler('orchestrator.heartbeat', (input) => {
    beats.push({ t: env.clock.t, input });
    return { ok: true };
  });
  env.f.setHandler(
    'inbox.wait',
    script(
      env,
      Array.from({ length: 5 }, () => ({ advance: 30_000 })),
    ),
  );
  try {
    await env.run();
    assert.deepEqual(
      beats.map((b) => b.t),
      [0, 60_000, 120_000],
    );
    assert.deepEqual(beats[0].input, { orchestratorId: 'orc_1', key: 'fak_o' });
  } finally {
    await env.f.close();
  }

  const lead = await setup('lead');
  try {
    lead.f.setHandler('inbox.wait', script(lead, [{}]));
    await lead.run();
    const hb = lead.f.calls.filter((c) => c.op === 'leads.heartbeat');
    assert.deepEqual(hb[0].input, { lead: { leadId: 'lead_1', key: 'fak_l' } });
  } finally {
    await lead.f.close();
  }
});

test('a parked lead prints once and stops', async () => {
  const env = await setup('lead', {
    'leads.heartbeat': () => ({ error: { code: 'not_found', message: 'no active lead' } }),
  });
  env.f.setHandler('inbox.wait', script(env, [{}, {}]));
  try {
    assert.equal(await env.run(), 'parked');
    assert.deepEqual(env.lines, ['factory: lead parked']);
    assert.equal(env.f.calls.filter((c) => c.op === 'leads.heartbeat').length, 1);
    assert.deepEqual(env.sleeps, []);
  } finally {
    await env.f.close();
  }
});

test('recovers after the server comes back', async () => {
  const env = await setup('lead');
  const down = { error: { code: 'unavailable', message: 'down' }, advance: 0 };
  const a = msg('msg_1');
  const b = msg('msg_2');
  env.f.setHandler('inbox.wait', script(env, [down, down, down, { messages: [a] }]));
  try {
    await env.run();
    assert.deepEqual(env.lines, [
      'factory: cannot reach Factory (unavailable), retrying',
      lineFor(a),
    ]);
    // The 15 s pause after the non-empty reply, not a backoff.
    assert.deepEqual(env.sleeps, [5_000, 10_000, 20_000, 15_000]);
  } finally {
    await env.f.close();
  }

  // The backoff caps at 60 s, warns once per outage, and both reset after a success.
  const env2 = await setup('lead');
  env2.f.setHandler(
    'inbox.wait',
    script(env2, [down, down, down, down, down, down, {}, down, down, down, { messages: [b] }]),
  );
  try {
    await env2.run();
    const warn = 'factory: cannot reach Factory (unavailable), retrying';
    assert.deepEqual(env2.lines, [warn, warn, lineFor(b)]);
    assert.deepEqual(
      env2.sleeps,
      [5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 5_000, 10_000, 20_000, 15_000],
    );
  } finally {
    await env2.f.close();
  }
});

test('the orchestrator prints a reconcile tick every 30 minutes only when one is needed; a lead never does', async () => {
  const tick = 'factory: reconcile tick';
  const steps = () => Array.from({ length: 7 }, () => ({ advance: 10 * MIN }));
  // A request waits and no lead runs.
  const orc = await setup('orchestrator', {
    'cards.list': ({ lanes }) =>
      lanes[0] === 'requested' ? [{ id: 'card_1', lane: 'requested', held: false }] : [],
  });
  writeSettings(join(orc.cwd, STATE_FILE), {
    role: 'orchestrator',
    orchestrator_id: 'orc_1',
    key: 'fak_o',
    team_id: 'team_1',
  });
  orc.f.setHandler('inbox.wait', script(orc, steps()));
  try {
    await orc.run();
    // Loop tops at 0, 10, …, 70 min: checks at 30 and 60 min.
    assert.deepEqual(orc.lines, [tick, tick]);
    assert.deepEqual(
      orc.f.calls.filter((c) => c.op === 'cards.list').map((c) => c.input),
      [
        { teamId: 'team_1', lanes: ['requested'] },
        { teamId: 'team_1', lanes: ['requested'] },
      ],
    );
  } finally {
    await orc.f.close();
  }

  // Nothing to do: no line, so the idle session spends no turn.
  const idle = await setup('orchestrator');
  writeSettings(join(idle.cwd, STATE_FILE), {
    role: 'orchestrator',
    orchestrator_id: 'orc_1',
    key: 'fak_o',
    team_id: 'team_1',
  });
  idle.f.setHandler('inbox.wait', script(idle, steps()));
  try {
    await idle.run();
    assert.deepEqual(idle.lines, []);
    assert.equal(idle.f.calls.filter((c) => c.op === 'cards.list').length, 4);
  } finally {
    await idle.f.close();
  }

  const lead = await setup('lead');
  lead.f.setHandler('inbox.wait', script(lead, steps()));
  try {
    await lead.run();
    assert.deepEqual(lead.lines, []);
  } finally {
    await lead.f.close();
  }
});

test('an unacked message is polled every 15 seconds, not in a tight loop', async () => {
  const env = await setup('lead');
  const a = msg('msg_1');
  let served = 0;
  // Like Factory: a delivered but unacked message comes back at once, with no long-poll wait.
  env.f.setHandler('inbox.wait', () => {
    if (env.clock.t > 10 * MIN) {
      env.ac.abort();
      return [];
    }
    served += 1;
    return [a];
  });
  try {
    await env.run();
    assert.ok(served <= 41, `served ${served} inbox.wait calls in 10 min`);
    assert.ok(env.sleeps.length > 0 && env.sleeps.every((ms) => ms === 15_000));
    assert.deepEqual(env.lines, [lineFor(a), lineFor(a)]);
  } finally {
    await env.f.close();
  }
});

test('an empty reply goes straight round without sleeping', async () => {
  const env = await setup('lead');
  env.f.setHandler('inbox.wait', script(env, [{}, {}, {}]));
  try {
    await env.run();
    assert.deepEqual(env.sleeps, []);
    assert.equal(waits(env.f).length, 4);
  } finally {
    await env.f.close();
  }
});

test('skips malformed inbox elements and reports other exceptions as error', async () => {
  const env = await setup('lead');
  const a = msg('msg_1');
  env.f.setHandler('inbox.wait', script(env, [{ messages: [null, 7, { kind: 'x' }, a] }]));
  try {
    await env.run();
    assert.deepEqual(env.lines, [lineFor(a)]);
  } finally {
    await env.f.close();
  }

  const lines = [];
  const ac = new AbortController();
  let n = 0;
  const env2 = await setup('lead');
  try {
    const r = await runMonitor({
      cwd: env2.cwd,
      dataDir: env2.dataDir,
      env: { AGENT_FACTORY_LEAD: '1' },
      out: (l) => lines.push(l),
      now: () => 0,
      sleep: async () => {},
      rpcImpl: async (creds, op) => {
        if (op !== 'inbox.wait') return { ok: true };
        if (++n > 3) ac.abort();
        throw new TypeError('boom');
      },
      signal: ac.signal,
    });
    assert.equal(r, 'aborted');
    assert.deepEqual(lines, ['factory: cannot reach Factory (error), retrying']);
  } finally {
    await env2.f.close();
  }
});
