import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { main } from '../scripts/factory.mjs';
import { STATE_FILE } from '../scripts/lib/agent.mjs';
import { FactoryError } from '../scripts/lib/rpc.mjs';
import { readSettings, writeSettings } from '../scripts/lib/settings.mjs';
import { tempDir } from './tmp.mjs';

const TOKEN = 'fpat_cli_token_123';
const KEY = 'fak_cli_key_456';

// A world for one run: temp HOME with saved credentials, an ORC folder, a fake Factory and exec.
function world({
  teams = [{ id: 't1', name: 'Team one', role: 'owner', personal: false }],
  missing = [],
  state,
  tty = false,
  answers = [],
  env = {},
} = {}) {
  const home = tempDir('af-cli-home-');
  const orc = tempDir('af-cli-orc-');
  const dataDir = join(home, '.agent-factory', 'runner');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dataDir, 'credentials.json'),
    JSON.stringify({ factoryUrl: 'https://f.example', token: TOKEN }),
    { mode: 0o600 },
  );
  if (state) writeSettings(join(orc, STATE_FILE), state);
  const calls = [];
  const execs = [];
  const out = [];
  const asked = [];
  const loops = [];
  const rpcImpl = async (creds, op, input) => {
    calls.push({ op, input, token: creds.token });
    if (op === 'me.get') return { userId: 'u1' };
    if (op === 'teams.list') return teams;
    if (op === 'orchestrator.register') return { orchestratorId: 'o-new', key: KEY };
    if (op === 'orchestrator.heartbeat') {
      if (input.key === 'fak_saved_key') return { ok: true };
      throw new FactoryError('not_found', 'Orchestrator not found');
    }
    return {};
  };
  const exec = async (cmd, args) => {
    execs.push([cmd, ...args]);
    if (cmd === 'sh' && args[1] === 'command -v "$1"') {
      if (missing.includes(args[3])) throw Object.assign(new Error('missing'), { code: 1 });
      return { stdout: `/usr/bin/${args[3]}\n` };
    }
    if (cmd === 'git' || cmd === 'tmux') {
      return { stdout: execFileSync(cmd, args, { encoding: 'utf8' }) };
    }
    return { stdout: '' };
  };
  const deps = {
    env: { ...env },
    cwd: orc,
    home,
    rpcImpl,
    exec,
    platform: 'linux',
    nodeVersion: '24.6.0',
    isTTY: tty,
    ask: async (q) => {
      asked.push(q);
      return tty ? (answers.shift() ?? '') : null;
    },
    print: (l) => out.push(l),
    loop: async (ctx) => {
      loops.push(ctx);
      return 0;
    },
  };
  const run = (argv) => main(argv, deps);
  return { home, orc, dataDir, calls, execs, out, asked, loops, deps, run };
}

const state = (w) => readSettings(join(w.orc, STATE_FILE))?.data;
const text = (w) => w.out.join('\n');
const saved = {
  role: 'orchestrator',
  team_id: 't1',
  orchestrator_id: 'o-saved',
  key: 'fak_saved_key',
  host: 'box',
  max_leads: 3,
  clones_dir: '~/.agent-factory/repos',
  trust_clones: false,
};

test('start reports every missing prerequisite at once and exits 2', async () => {
  const w = world({ missing: ['tmux', 'socat'] });
  assert.equal(await w.run(['start']), 2);
  assert.match(text(w), /tmux/);
  assert.match(text(w), /socat/);
  assert.match(text(w), /apt install/);
  assert.ok(!w.calls.some((c) => c.op === 'orchestrator.register'));
});

test('start refuses an old Node', async () => {
  const w = world();
  w.deps.nodeVersion = '22.20.0';
  assert.equal(await w.run(['start']), 2);
  assert.match(text(w), /22\.21/);
});

test("start refuses a lead's folder", async () => {
  const w = world({ state: { role: 'lead', lead_id: 'l1', key: 'k', card_id: 'c1' } });
  assert.equal(await w.run(['start', '--trust-clones', 'no']), 2);
  assert.match(text(w), /lead/);
  assert.ok(!w.calls.some((c) => c.op === 'orchestrator.register'));
});

test('start picks the only team, registers and prints the folder', async () => {
  const w = world();
  assert.equal(await w.run(['start', '--trust-clones', 'no']), 0);
  assert.ok(w.out[0].includes(w.orc));
  const reg = w.calls.find((c) => c.op === 'orchestrator.register');
  assert.equal(reg.input.teamId, 't1');
  assert.equal(state(w).orchestrator_id, 'o-new');
  assert.equal(w.loops.length, 1);
  assert.equal(w.loops[0].orc().orchestrator_id, 'o-new');
  assert.equal(w.loops[0].orc().key, undefined);
});

test('start with several teams and no terminal asks for --team (exit 2)', async () => {
  const teams = [
    { id: 't1', name: 'One', role: 'owner', personal: false },
    { id: 't2', name: 'Two', role: 'member', personal: false },
  ];
  const w = world({ teams });
  assert.equal(await w.run(['start', '--trust-clones', 'no']), 2);
  assert.match(text(w), /--team/);
  assert.match(text(w), /t2/);
  const w2 = world({ teams });
  assert.equal(await w2.run(['start', '--team', 't2', '--trust-clones', 'no']), 0);
  assert.equal(state(w2).team_id, 't2');
});

test("start in a folder with no registration warns that it retires the team's orchestrator and, on a terminal, asks first", async () => {
  const w = world({ tty: true, answers: ['n'] });
  assert.equal(await w.run(['start', '--trust-clones', 'no']), 2);
  assert.match(w.asked.join('\n'), /retire/);
  assert.ok(w.asked.join('\n').includes(w.orc));
  assert.ok(!w.calls.some((c) => c.op === 'orchestrator.register'));
  const w2 = world({ tty: true, answers: ['y'] });
  assert.equal(await w2.run(['start', '--trust-clones', 'no']), 0);
});

test('start reuses a saved registration that still answers, without asking', async () => {
  const w = world({ state: saved, tty: true });
  assert.equal(await w.run(['start']), 0);
  assert.ok(!w.calls.some((c) => c.op === 'orchestrator.register'));
  assert.equal(w.asked.length, 0);
  assert.equal(state(w).orchestrator_id, 'o-saved');
});

test('start saves --trust-clones, and without it and a terminal exits 2', async () => {
  const w = world();
  assert.equal(await w.run(['start']), 2);
  assert.match(text(w), /--trust-clones/);
  const w2 = world();
  assert.equal(await w2.run(['start', '--trust-clones', 'yes']), 0);
  assert.equal(state(w2).trust_clones, true);
  const w3 = world({ tty: true, answers: ['y', 'n'] });
  assert.equal(await w3.run(['start']), 0);
  assert.equal(state(w3).trust_clones, false);
});

test('start keeps the state file out of git', async () => {
  const w = world();
  execFileSync('git', ['init', '-q', w.orc]);
  assert.equal(await w.run(['start', '--trust-clones', 'no']), 0);
  const exclude = readFileSync(join(w.orc, '.git', 'info', 'exclude'), 'utf8');
  assert.match(exclude, /^\.claude\/\*\.local\.md$/m);
  assert.match(exclude, /^\.claude\/agent-factory\/$/m);
});

test('start clears stopped_at', async () => {
  const w = world({ state: { ...saved, stopped_at: '2026-12-15T00:00:00Z' } });
  assert.equal(await w.run(['start']), 0);
  assert.equal(state(w).stopped_at, undefined);
});

test('ORC comes from INIT_CWD when npm runs it', async () => {
  const w = world();
  const other = tempDir('af-cli-init-');
  w.deps.env.INIT_CWD = other;
  assert.equal(await w.run(['start', '--trust-clones', 'no']), 0);
  assert.ok(existsSync(join(other, STATE_FILE)));
  assert.ok(w.out[0].includes(other));
});

test('the loop context calls Factory as the orchestrator, and as the person', async () => {
  const w = world();
  assert.equal(await w.run(['start', '--trust-clones', 'no']), 0);
  const ctx = w.loops[0];
  await ctx.call('inbox.ack', { messageId: 'm1' });
  await ctx.call('cards.claim', { cardId: 'c1' });
  await ctx.personRpc('cards.list', { teamId: 't1', lanes: ['requested'] });
  const [ack, claim, list] = w.calls.slice(-3);
  assert.deepEqual(ack.input, { messageId: 'm1', agent: { orchestratorId: 'o-new', key: KEY } });
  assert.deepEqual(claim.input, { cardId: 'c1', orchestratorId: 'o-new', key: KEY });
  assert.deepEqual(list.input, { teamId: 't1', lanes: ['requested'] });
  assert.deepEqual(ctx.secrets().sort(), [KEY, TOKEN].sort());
});

test('first run without credentials and without a terminal exits 2', async () => {
  const w = world();
  writeFileSync(join(w.dataDir, 'credentials.json'), '');
  assert.equal(await w.run(['start', '--trust-clones', 'no']), 2);
  assert.match(text(w), /FACTORY_TOKEN/);
});

test('status and stop run on ORC', async () => {
  const w = world({ state: saved });
  assert.equal(await w.run(['status']), 0);
  assert.ok(w.out.includes('No leads.'));
  assert.equal(await w.run(['stop']), 0);
  assert.ok(state(w).stopped_at);
});

test('login replaces the credentials', async () => {
  const w = world({ env: { FACTORY_URL: 'https://g.example', FACTORY_TOKEN: 'fpat_new_token' } });
  assert.equal(await w.run(['login']), 0);
  const creds = JSON.parse(readFileSync(join(w.dataDir, 'credentials.json'), 'utf8'));
  assert.equal(creds.token, 'fpat_new_token');
  assert.ok(!text(w).includes('fpat_new_token'));
});

test('an unknown command prints usage and exits 2', async () => {
  const w = world();
  assert.equal(await w.run(['frobnicate']), 2);
  assert.match(text(w), /usage/);
});

test('no argv passed to exec contains the key or the token, and nothing printed does', async () => {
  const w = world();
  execFileSync('git', ['init', '-q', w.orc]);
  assert.equal(await w.run(['start', '--trust-clones', 'no']), 0);
  for (const argv of w.execs)
    for (const a of argv) assert.ok(!a.includes(KEY) && !a.includes(TOKEN), a);
  assert.ok(!text(w).includes(KEY) && !text(w).includes(TOKEN));
});

test('a relative --dir is taken from where npm was run', async () => {
  const w = world();
  const typedIn = tempDir('af-cli-typed-');
  mkdirSync(join(typedIn, 'fac'));
  w.deps.env.INIT_CWD = typedIn;
  assert.equal(await w.run(['start', '--dir', 'fac', '--trust-clones', 'no']), 0);
  assert.ok(existsSync(join(typedIn, 'fac', STATE_FILE)));
});

test('a malformed state file never prints the key', async () => {
  const w = world();
  mkdirSync(join(w.orc, '.claude'));
  writeFileSync(
    join(w.orc, STATE_FILE),
    '---\nrole: orchestrator\n  key: fak_SECRETKEY999\n---\n',
    { mode: 0o600 },
  );
  assert.equal(await w.run(['start', '--trust-clones', 'no']), 2);
  assert.match(text(w), /malformed/);
  assert.ok(!text(w).includes('fak_SECRETKEY999'), text(w));
});

test('a state file broken while running: calls fail without the key, secrets still mask it', async () => {
  const w = world();
  assert.equal(await w.run(['start', '--trust-clones', 'no']), 0);
  const ctx = w.loops[0];
  assert.ok(ctx.secrets().includes(KEY));
  writeFileSync(join(w.orc, STATE_FILE), `---\nrole: orchestrator\n  key: ${KEY}\n---\n`);
  assert.ok(ctx.secrets().includes(KEY));
  await assert.rejects(ctx.call('inbox.wait', {}), (e) => !String(e.message).includes(KEY));
});

test('switching the folder to another team warns and, on a terminal, asks first', async () => {
  const teams = [
    { id: 't1', name: 'One', role: 'owner', personal: false },
    { id: 't2', name: 'Two', role: 'member', personal: false },
  ];
  const w = world({ teams, state: saved, tty: true, answers: ['n'] });
  assert.equal(await w.run(['start', '--team', 't2']), 2);
  assert.match(w.asked.join('\n'), /retire/);
  assert.ok(!w.calls.some((c) => c.op === 'orchestrator.register'));
});
