#!/usr/bin/env node
// The factory program: runs a Factory team's orchestrator in this terminal, with no Claude
// session. It registers (or reuses the saved registration), waits on Factory's inbox, claims new
// cards and starts one lead per card in tmux with the launcher, and reconciles with the board.
//
//   factory.mjs start [--team <teamId>] [--dir <folder>] [--trust-clones yes|no]
//   factory.mjs status [--prune] [--dir <folder>]
//   factory.mjs stop [--dir <folder>]
//   factory.mjs login
//
// The orchestrator folder (ORC) is --dir, else INIT_CWD (where `npm run factory` was typed), else
// the current folder. Credentials live in ~/.agent-factory/runner/credentials.json (0600).
// Exit codes: 0 stopped, 1 unexpected error, 2 setup or usage, 3 replaced or retired, 4 token refused.
// The orchestrator key and the token never reach argv, a printed line or an error message.

import { execFile } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { launchLead, relaunchLead } from './launch-lead.mjs';
import { STATE_FILE } from './lib/agent.mjs';
import { mask, parseArgs, publicView } from './lib/orchestrator.mjs';
import { runLoop } from './lib/orchestrator-loop.mjs';
import { clean } from './lib/orchestrator-text.mjs';
import { reconcileNeeded } from './lib/reconcile-check.mjs';
import { rpc } from './lib/rpc.mjs';
import { ensureCredentials, runnerDataDir, SetupError } from './lib/runner-credentials.mjs';
import { readSettings, writeSettings } from './lib/settings.mjs';
import { registerOrchestrator } from './orchestrator-register.mjs';
import { leadStatus } from './status.mjs';
import { stopLeads } from './stop.mjs';

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const USAGE = [
  'usage: factory.mjs start [--team <teamId>] [--dir <folder>] [--trust-clones yes|no]',
  '       factory.mjs status [--prune] [--dir <folder>]',
  '       factory.mjs stop [--dir <folder>]',
  '       factory.mjs login',
].join('\n');
const INSTALL =
  'Install: Debian or Ubuntu `sudo apt install tmux git gh nodejs bubblewrap socat`; Fedora `sudo dnf install tmux git gh nodejs bubblewrap socat`; macOS `brew install tmux git gh node`. Node 22.21+ or 24.5+: https://nodejs.org.';
// Orchestrator calls take the key in one of two shapes.
const DIRECT_KEY = new Set(['cards.claim', 'orchestrator.heartbeat']);
const ONE_MINUTE_MS = 60_000;

const execFileP = promisify(execFile);
// Children run in their own process group, so Ctrl-C in this terminal reaches only the program,
// which then finishes the current message instead of leaving a half-made clone.
async function defaultExec(cmd, args, opts = {}) {
  const { stdout } = await execFileP(cmd, args, {
    ...opts,
    detached: true,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return { stdout };
}

// Asks on the terminal; null without one. A secret answer is not echoed.
function terminalAsk(question, { secret = false } = {}) {
  if (!process.stdin.isTTY) return Promise.resolve(null);
  let muted = false;
  const output = new Writable({
    write(chunk, _enc, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  return new Promise((done) => {
    rl.question(question, (answer) => {
      rl.close();
      if (secret) process.stdout.write('\n');
      done(answer);
    });
    muted = secret;
  });
}

const yes = (answer) => /^y(es)?$/i.test(String(answer ?? '').trim());

function readState(orc) {
  try {
    return readSettings(join(orc, STATE_FILE));
  } catch {
    // Never echo the parse error: it quotes the offending line, which may be the key.
    throw new SetupError(`${join(orc, STATE_FILE)} is malformed; fix or remove it.`);
  }
}

const nodeOk = (version) => {
  const [major, minor] = String(version).split('.').map(Number);
  return (major === 22 && minor >= 21) || (major === 24 && minor >= 5) || major > 24;
};

async function checkPrerequisites({ exec, platform, nodeVersion }) {
  const problems = [];
  const tools = ['tmux', 'git', 'gh', 'node', ...(platform === 'linux' ? ['bwrap', 'socat'] : [])];
  const missing = [];
  for (const tool of tools) {
    try {
      await exec('sh', ['-c', 'command -v "$1"', 'sh', tool]);
    } catch {
      missing.push(tool);
    }
  }
  if (missing.length) problems.push(`missing: ${missing.join(', ')}. ${INSTALL}`);
  if (!nodeOk(nodeVersion))
    problems.push(
      `Node ${nodeVersion} is too old: the leads' helpers need 22.21 or later in the 22 line, or 24.5 or later.`,
    );
  if (platform === 'linux' && !missing.includes('bwrap')) {
    try {
      await exec('bwrap', ['--ro-bind', '/', '/', 'true']);
    } catch {
      problems.push(
        "bwrap can't start a sandbox here (on Ubuntu 24.04 and later AppArmor can forbid it); the leads' sandbox needs it. See the agent-factory README's fix.",
      );
    }
  }
  if (problems.length) throw new SetupError(problems.join('\n'));
}

async function pickTeam({ teamFlag, saved, creds, rpcImpl, ask, isTTY }) {
  const teams = (await rpcImpl(creds, 'teams.list', {})) ?? [];
  const list = () => teams.map((t) => `  ${t.id}  ${clean(t.name)}`).join('\n');
  if (teamFlag) {
    if (!teams.some((t) => t.id === teamFlag))
      throw new SetupError(`You are not in a team ${clean(teamFlag)}. Your teams:\n${list()}`);
    return teamFlag;
  }
  if (saved && teams.some((t) => t.id === saved)) return saved;
  if (teams.length === 1) return teams[0].id;
  if (teams.length === 0) throw new SetupError('You are in no Factory team.');
  if (isTTY) {
    const answer = await ask(
      `Which team? \n${teams.map((t, i) => `  ${i + 1}. ${clean(t.name)} (${t.id})`).join('\n')}\nNumber: `,
    );
    const team = teams[Number(answer) - 1];
    if (team) return team.id;
  }
  throw new SetupError(`You are in several teams: start again with --team <teamId>.\n${list()}`);
}

// When ORC is a git repo, keeps the state file and the leads index out of it.
async function excludeFromGit(orc, exec) {
  try {
    await exec('git', ['-C', orc, 'rev-parse', '--is-inside-work-tree']);
  } catch {
    return;
  }
  try {
    await exec('git', ['-C', orc, 'check-ignore', '-q', '.claude/agent-factory.local.md']);
    return;
  } catch {
    // Not ignored yet.
  }
  const { stdout } = await exec('git', ['-C', orc, 'rev-parse', '--git-path', 'info/exclude']);
  const file = resolve(orc, stdout.trim());
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    // No exclude file yet.
  }
  const lead = text && !text.endsWith('\n') ? '\n' : '';
  appendFileSync(file, `${lead}.claude/*.local.md\n.claude/agent-factory/\n`);
}

// The context the loop and the message handling run with (see lib/orchestrator-work.mjs).
function makeContext({ orc, dataDir, creds, rpcImpl, exec, print, home, env }) {
  const file = join(orc, STATE_FILE);
  let lastKey;
  const full = () => {
    let data;
    try {
      data = readSettings(file)?.data ?? {};
    } catch {
      // Never echo the parse error: it quotes the offending line, which may be the key.
      throw new Error(`${file} is malformed; fix or remove it`);
    }
    if (data.key) lastKey = data.key;
    return data;
  };
  const ctx = {
    orc: () => publicView(full()),
    secrets: () => {
      try {
        full();
      } catch {
        // Keep masking the last key read.
      }
      return [lastKey, creds.token].filter(Boolean);
    },
    call: async (op, input = {}, opts = {}) => {
      const { orchestrator_id: orchestratorId, key } = full();
      const withKey = DIRECT_KEY.has(op)
        ? { ...input, orchestratorId, key }
        : { ...input, agent: { orchestratorId, key } };
      return rpcImpl(creds, op, withKey, opts);
    },
    personRpc: (op, input = {}) => rpcImpl(creds, op, input),
    launch: (cardId, feature) =>
      launchLead({
        orchestratorDir: orc,
        cardId,
        feature,
        pluginRoot: PLUGIN_ROOT,
        dataDir,
        exec,
        rpcImpl,
        home,
        claudeConfigDir: env.CLAUDE_CONFIG_DIR,
      }),
    relaunch: (worktree) =>
      relaunchLead({
        worktree,
        orchestratorDir: orc,
        pluginRoot: PLUGIN_ROOT,
        dataDir,
        exec,
        rpcImpl,
        home,
        claudeConfigDir: env.CLAUDE_CONFIG_DIR,
      }),
    status: ({ prune = false } = {}) =>
      leadStatus({ orchestratorDir: orc, dataDir, exec, rpcImpl, prune, home }),
    print,
    now: () => Date.now(),
  };
  full();
  return ctx;
}

async function start({ flags, orc, dataDir, deps, print, secrets }) {
  const { exec, rpcImpl, ask, isTTY, env, home } = deps;
  if (flags['trust-clones'] && !['yes', 'no'].includes(flags['trust-clones']))
    throw new SetupError('--trust-clones takes yes or no');
  await checkPrerequisites(deps);
  const before = readState(orc)?.data;
  if (before?.role === 'lead')
    throw new SetupError(`${orc} is a lead's folder: start the factory in another folder.`);

  const creds = await ensureCredentials({ dataDir, env, ask, rpcImpl });
  secrets.push(creds.token);
  // Not passed on to tmux and the leads: they never get the person's token from the environment.
  delete env.FACTORY_TOKEN;
  const teamId = await pickTeam({
    teamFlag: flags.team,
    saved: before?.team_id,
    creds,
    rpcImpl,
    ask,
    isTTY,
  });

  if (!before?.orchestrator_id || before.team_id !== teamId) {
    const warning = before?.orchestrator_id
      ? `${orc} is registered for team ${before.team_id}. Registering it for ${teamId} retires that team's running orchestrator, if any.`
      : `No factory is registered in ${orc}. Starting one here retires the team's running orchestrator, if any (to keep it, run this in its folder instead).`;
    if (isTTY) {
      if (!yes(await ask(`${warning}\nContinue? [y/N] `))) throw new SetupError('Not started.');
    } else print(warning);
  }
  const reg = await registerOrchestrator({
    orchestratorDir: orc,
    dataDir,
    teamId,
    host: hostname(),
    rpcImpl,
  });
  if (!reg.reused && before?.orchestrator_id && before.team_id === teamId)
    print(
      "The saved registration no longer answered: registered again, which retires the team's other orchestrator, if any.",
    );

  const after = readSettings(join(orc, STATE_FILE));
  if (typeof after.data.trust_clones !== 'boolean' || flags['trust-clones']) {
    let trust;
    if (flags['trust-clones']) trust = flags['trust-clones'] === 'yes';
    else if (isTTY)
      trust = yes(
        await ask(
          'Let the factory mark its own clones as trusted in Claude Code\'s config? Each lead runs in a new folder under the clones folder (default ~/.agent-factory/repos). Yes: only those folders are marked. No: each new lead stops at "trust needed" until you run `claude` once in its folder. [y/n] ',
        ),
      );
    else
      throw new SetupError(
        'Start again with --trust-clones yes or --trust-clones no: may the factory mark its own clones as trusted in Claude Code?',
      );
    writeSettings(join(orc, STATE_FILE), { ...after.data, trust_clones: trust }, after.body);
  }
  await excludeFromGit(orc, exec);

  print(
    `factory: team ${teamId}, orchestrator ${reg.orchestratorId}${reg.reused ? ' (reused)' : ''}. Ctrl-C stops waiting; leads keep running.`,
  );
  const ctx = makeContext({ orc, dataDir, creds, rpcImpl, exec, print, home, env });
  let lastCheck = 0;
  const needsReconcile = async () => {
    if (Date.now() - lastCheck < ONE_MINUTE_MS) return null;
    lastCheck = Date.now();
    return reconcileNeeded({
      orchestratorDir: orc,
      orc: ctx.orc(),
      creds,
      rpcImpl,
      exec,
      now: Date.now(),
      home,
      claudeConfigDir: env.CLAUDE_CONFIG_DIR,
      skip: (dir) => ctx.held?.(dir) ?? false,
    });
  };
  return deps.loop(ctx, { needsReconcile });
}

export async function main(argv, deps) {
  const print = deps.print;
  const [command, ...rest] = argv;
  const prune = command === 'status' && rest.includes('--prune');
  const args = parseArgs(
    rest.filter((a) => !(prune && a === '--prune')),
    ['team', 'dir', 'trust-clones'],
  );
  if (!['start', 'status', 'stop', 'login'].includes(command) || !args || args.positional.length) {
    print(USAGE);
    return 2;
  }
  const { flags } = args;
  // Where the command was typed: npm runs scripts from the package root, and says where in INIT_CWD.
  const here = deps.env.INIT_CWD ?? deps.cwd;
  const orc = resolve(here, flags.dir ?? '.');
  const dataDir = runnerDataDir(deps.home);
  let secrets = [];
  try {
    if (command === 'login') {
      const creds = await ensureCredentials({
        dataDir,
        env: deps.env,
        ask: deps.ask,
        rpcImpl: deps.rpcImpl,
        force: true,
      });
      secrets = [creds.token];
      print(`Saved the Factory credentials for ${creds.factoryUrl}.`);
      return 0;
    }
    print(`factory folder: ${orc}`);
    if (command === 'status') {
      const { lines } = await leadStatus({
        orchestratorDir: orc,
        dataDir,
        exec: deps.exec,
        rpcImpl: deps.rpcImpl,
        prune,
        home: deps.home,
      });
      for (const l of lines) print(l);
      return 0;
    }
    if (command === 'stop') {
      const { stopped, notRunning, failed } = await stopLeads({
        orchestratorDir: orc,
        exec: deps.exec,
      });
      print(
        `asked ${stopped} lead(s) to stop; not running: ${notRunning.length}; failed: ${failed.length}`,
      );
      for (const f of failed) print(`  could not stop: ${f}`);
      return failed.length ? 1 : 0;
    }
    return await start({
      flags,
      orc,
      dataDir,
      deps,
      secrets,
      print: (l) => print(mask(l, secrets)),
    });
  } catch (e) {
    try {
      secrets.push(readSettings(join(orc, STATE_FILE))?.data?.key);
    } catch {
      // Nothing more to mask.
    }
    const message = mask(String(e?.message ?? e), secrets);
    if (e instanceof SetupError) {
      print(message);
      return 2;
    }
    print(`factory: ${e?.code ? `${e.code}: ` : ''}${message}`);
    return e?.code === 'unauthenticated' ? 4 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  let stopping = false;
  const onSignal = () => {
    if (stopping) process.exit(130);
    stopping = true;
    console.error('factory: stopping after the current message (Ctrl-C again to quit now)');
    controller.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const sleep = (ms, signal) =>
    new Promise((done) => {
      const t = setTimeout(done, ms);
      signal?.addEventListener('abort', () => {
        clearTimeout(t);
        done();
      });
    });
  const code = await main(process.argv.slice(2), {
    env: process.env,
    cwd: process.cwd(),
    home: homedir(),
    rpcImpl: rpc,
    exec: defaultExec,
    platform: process.platform,
    nodeVersion: process.versions.node,
    // The answers come from stdin: a piped stdout (`| tee`) still asks.
    isTTY: Boolean(process.stdin.isTTY),
    ask: terminalAsk,
    print: (line) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`),
    loop: (ctx, { needsReconcile }) =>
      runLoop({ ctx, signal: controller.signal, sleep, needsReconcile }),
  });
  process.exit(code);
}
