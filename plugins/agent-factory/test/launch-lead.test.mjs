import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ensureCloneTrust, launchLead, relaunchLead } from '../scripts/launch-lead.mjs';
import { STATE_FILE } from '../scripts/lib/agent.mjs';
import { leadSettings } from '../scripts/lib/lead-settings.mjs';
import { readSettings, writeSettings } from '../scripts/lib/settings.mjs';
import { startFakeFactory } from './fake-factory.mjs';
import { tempDir } from './tmp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(here, '..');
const HELPER = join(PLUGIN_ROOT, 'scripts', 'git-credential-factory');
const execFileP = promisify(execFile);

const ORC_KEY = 'fak_ORCHESTRATORSECRET';
const LEAD_KEY = 'fak_LEADSECRET';
const GH_TOKEN = 'ghs_GITHUBSECRET';
const PAT = 'fpat_PERSONSECRET';
const SECRETS = [
  ORC_KEY,
  LEAD_KEY,
  GH_TOKEN,
  PAT,
  Buffer.from(`x-access-token:${GH_TOKEN}`).toString('base64'),
];

const PERSON_AUTH_VARS = [
  'SSH_AUTH_SOCK',
  'SSH_ASKPASS',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  // The person's Factory token, which the factory program reads from its environment.
  'FACTORY_TOKEN',
  'FACTORY_URL',
];
// What the pane command runs before `claude`.
const GIT_LOCATION_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'];
const GIT_TRACE_VARS = [
  'GIT_TRACE',
  'GIT_TRACE_CURL',
  'GIT_TRACE_CURL_NO_DATA',
  'GIT_TRACE_PACKET',
  'GIT_TRACE_PACK_ACCESS',
  'GIT_TRACE_PACKFILE',
  'GIT_TRACE_PERFORMANCE',
  'GIT_TRACE_SETUP',
  'GIT_TRACE_SHALLOW',
  'GIT_TRACE2',
  'GIT_TRACE2_EVENT',
  'GIT_TRACE2_PERF',
  'GIT_TRACE_REDACT',
  'GIT_CURL_VERBOSE',
];
const leadEnvArgs = (dataDir, claudeConfigDir = null) => [
  'env',
  ...[
    ...PERSON_AUTH_VARS,
    ...GIT_LOCATION_VARS,
    ...GIT_TRACE_VARS,
    ...(claudeConfigDir ? [] : ['CLAUDE_CONFIG_DIR']),
  ].flatMap((v) => ['-u', v]),
  ...(claudeConfigDir ? [`CLAUDE_CONFIG_DIR=${claudeConfigDir}`] : []),
  'GIT_ASKPASS=',
  'GIT_CONFIG_GLOBAL=/dev/null',
  'GIT_CONFIG_NOSYSTEM=1',
  `GH_CONFIG_DIR=${join(dataDir, 'gh-empty')}`,
  'AGENT_FACTORY_LEAD=1',
];
// The launcher-owned settings file the lead's claude starts with.
const settingsArg = (dataDir, leadId = 'lead_1') => [
  '--settings',
  join(dataDir, 'leads', `${leadId}.settings.json`),
];
// A conversation Claude Code would continue in `folder` (its projects folder holds a transcript).
function fakeConversation(configDir, folder) {
  const dir = join(configDir, 'projects', folder.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'c0ffee.jsonl'), '{}\n');
}
// The launcher's own git config, in front of its token header.
const LAUNCHER_GIT_CONFIG = [
  ['core.hooksPath', '/dev/null'],
  ['credential.helper', ''],
  ['core.fsmonitor', 'false'],
  ['http.sslVerify', 'true'],
  ['http.proxy', ''],
  ['protocol.allow', 'never'],
  ['protocol.https.allow', 'always'],
];
const envConfig = (env) =>
  Array.from({ length: Number(env.GIT_CONFIG_COUNT ?? 0) }, (_, i) => [
    env[`GIT_CONFIG_KEY_${i}`],
    env[`GIT_CONFIG_VALUE_${i}`],
  ]);
const tmp = () => realpathSync(tempDir('af-launch-'));
const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: cleanGitEnv() }).trim();
function cleanGitEnv(extra = {}) {
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...extra,
  };
  for (const k of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(k)) delete env[k];
  return env;
}

// "GitHub": a bare repo whose default branch is `trunk` (so the launcher must read it), with a
// repo file, a PR branch `fix-thing` and its `refs/pull/7/head`.
function makeGitHub(root) {
  const src = join(root, 'src');
  mkdirSync(join(src, '.claude'), { recursive: true });
  git(src, 'init', '-q', '-b', 'trunk');
  writeFileSync(
    join(src, '.claude', 'agent-factory.md'),
    '---\nallowed_domains: ["*.ytimg.com"]\n---\nNotes.\n',
  );
  git(src, 'add', '.');
  git(src, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  git(src, 'checkout', '-q', '-b', 'fix-thing');
  git(
    src,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'pr work',
  );
  git(src, 'checkout', '-q', 'trunk');
  const bare = join(root, 'github', 'o', 'r.git');
  mkdirSync(dirname(bare), { recursive: true });
  git(root, 'clone', '-q', '--bare', src, bare);
  git(bare, 'update-ref', 'refs/pull/7/head', 'refs/heads/fix-thing');
  return bare;
}

async function setup(opts = {}) {
  const { card = {}, register } = opts;
  // Trusted by default; an explicit undefined leaves trust_clones out of the orchestrator file.
  const trustClones = 'trustClones' in opts ? opts.trustClones : true;
  const root = tmp();
  const bare = makeGitHub(root);
  const home = join(root, 'home');
  mkdirSync(home);
  const registered = [];
  const moves = [];
  const f = await startFakeFactory({
    'cards.move': (input) => {
      moves.push(input);
      return { id: input.cardId, lane: input.lane };
    },
    'cards.get': (input) => ({
      id: input.cardId,
      teamId: 'team_1',
      repoId: 'repo_1',
      repoFullName: 'o/r',
      title: 'CSV export',
      source: 'issue',
      sourceNumber: 12,
      lane: 'starting',
      pull: null,
      lead: { id: 'lead_1', state: 'active' },
      ...card,
    }),
    'leads.register': (input) => {
      registered.push(input);
      if (register) {
        const out = register(input);
        if (out) return out;
      }
      return { leadId: 'lead_1', key: LEAD_KEY, label: `lead:${input.feature}` };
    },
    'github.token': () => ({
      token: GH_TOKEN,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      repoFullName: 'o/r',
    }),
    'GET /api/capabilities': () => ({
      body: { ok: true, data: { github: true, appSlug: 'test-factory' } },
    }),
    // GitHub's REST API (the same fake server stands in for it): the App's bot account.
    'GET /users/test-factory[bot]': () => ({
      body: { login: 'test-factory[bot]', id: 4242, type: 'Bot' },
    }),
  });
  const dataDir = join(root, 'data');
  mkdirSync(dataDir);
  writeFileSync(
    join(dataDir, 'credentials.json'),
    JSON.stringify({ factoryUrl: f.url, token: PAT }),
  );
  const orchestratorDir = join(root, 'orc');
  writeSettings(join(orchestratorDir, STATE_FILE), {
    role: 'orchestrator',
    factory_url: f.url,
    team_id: 'team_1',
    orchestrator_id: 'orc_1',
    key: ORC_KEY,
    host: 'box',
    max_leads: 3,
    clones_dir: join(root, 'clones'),
    ...(trustClones === undefined ? {} : { trust_clones: trustClones }),
  });
  const calls = [];
  const sessions = new Set();
  // Real git (with "GitHub" redirected to the bare repo through the same env config the
  // launcher uses), fake tmux.
  const exec = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args: [...args], opts });
    if (cmd === 'tmux') {
      if (args[0] === 'has-session') {
        if (!sessions.has(args[2].replace(/^=/, '')))
          throw Object.assign(new Error('no session'), { code: 1 });
        return { stdout: '' };
      }
      if (args[0] === 'new-session') sessions.add(args[args.indexOf('-s') + 1]);
      return { stdout: '' };
    }
    const env = { ...(opts.env ?? process.env) };
    const n = Number(env.GIT_CONFIG_COUNT ?? 0);
    env[`GIT_CONFIG_KEY_${n}`] = `url.${bare}.insteadOf`;
    env[`GIT_CONFIG_VALUE_${n}`] = 'https://github.com/o/r.git';
    // The stand-in is a local path, which the launcher's protocol.allow=never would refuse.
    env[`GIT_CONFIG_KEY_${n + 1}`] = 'protocol.file.allow';
    env[`GIT_CONFIG_VALUE_${n + 1}`] = 'always';
    env.GIT_CONFIG_COUNT = String(n + 2);
    const { stdout } = await execFileP(cmd, args, { ...opts, env, encoding: 'utf8' });
    return { stdout };
  };
  // The factory's cache, the folder of lead clones, and the first lead's clone.
  const cache = join(root, 'clones', 'o', 'r.git');
  const repoDir = join(root, 'clones', 'o', 'r');
  const clone = join(repoDir, 'af-csv-export');
  return {
    root,
    bare,
    home,
    f,
    registered,
    moves,
    dataDir,
    orchestratorDir,
    calls,
    sessions,
    exec,
    cache,
    repoDir,
    clone,
  };
}

const launch = (s, extra = {}) =>
  launchLead({
    orchestratorDir: s.orchestratorDir,
    cardId: 'card_1',
    feature: 'csv-export',
    pluginRoot: PLUGIN_ROOT,
    dataDir: s.dataDir,
    exec: s.exec,
    home: s.home,
    githubApiUrl: s.f.url,
    claudeConfigDir: null,
    ...extra,
  });

test('creates the cache, the lead clone, lead file, settings and exclude, and starts tmux', async () => {
  const s = await setup();
  try {
    const out = await launch(s);
    const worktree = s.clone;
    assert.deepEqual(out, {
      leadId: 'lead_1',
      label: 'lead:csv-export',
      worktree,
      tmuxSession: 'af-csv-export',
    });

    // Registered with the orchestrator's key and the launch facts; no prNumber for an issue card.
    assert.equal(s.registered.length, 1);
    const reg = s.registered[0];
    assert.deepEqual(reg.orchestrator, { orchestratorId: 'orc_1', key: ORC_KEY });
    assert.equal(reg.cardId, 'card_1');
    assert.equal(reg.feature, 'csv-export');
    assert.equal(reg.branch, 'feat/csv-export');
    assert.equal(reg.tmuxSession, 'af-csv-export');
    assert.equal(typeof reg.host, 'string');
    assert.ok(reg.host.length > 0);
    assert.equal('prNumber' in reg, false);
    // github.token was asked for with the new lead's key.
    const tokenCall = s.f.calls.find((c) => c.op === 'github.token');
    assert.deepEqual(tokenCall.input, { lead: { leadId: 'lead_1', key: LEAD_KEY } });

    // The cache: a bare copy of GitHub's branches, HEAD on the default branch.
    assert.equal(git(s.cache, 'rev-parse', '--is-bare-repository'), 'true');
    assert.equal(
      git(s.cache, 'rev-parse', 'refs/heads/trunk'),
      git(s.bare, 'rev-parse', 'refs/heads/trunk'),
    );
    assert.equal(git(s.cache, 'symbolic-ref', 'HEAD'), 'refs/heads/trunk');
    // The lead's own clone borrows the cache's objects; its .git is inside its folder.
    assert.equal(statSync(join(worktree, '.git')).isDirectory(), true);
    assert.equal(
      readFileSync(join(worktree, '.git', 'objects', 'info', 'alternates'), 'utf8').trim(),
      join(s.cache, 'objects'),
    );
    // The lead clone: remote, and credential helpers reset to the factory helper only.
    assert.equal(git(s.clone, 'config', 'remote.origin.url'), 'https://github.com/o/r.git');
    const helpers = execFileSync('git', ['config', '--local', '--get-all', 'credential.helper'], {
      cwd: s.clone,
      encoding: 'utf8',
      env: cleanGitEnv(),
    })
      .replace(/\n$/, '')
      .split('\n');
    assert.equal(helpers.length, 2);
    assert.equal(helpers[0], '');
    assert.equal(
      helpers[1],
      `!env -u NO_PROXY -u no_proxy node --use-env-proxy '${HELPER}' '${s.dataDir}'`,
    );
    // Commits are the App's bot account's: its slug from Factory, its id from GitHub.
    assert.equal(git(s.clone, 'config', '--local', 'user.name'), 'test-factory[bot]');
    assert.equal(
      git(s.clone, 'config', '--local', 'user.email'),
      '4242+test-factory[bot]@users.noreply.github.com',
    );
    // GitHub was asked with the lead's installation token.
    assert.equal(
      s.f.calls.find((c) => c.op === 'GET /users/test-factory[bot]').auth,
      `Bearer ${GH_TOKEN}`,
    );
    // Pushing needs no -u (which would write .git/config from the sandbox): the branch already
    // tracks its namesake on origin.
    assert.equal(git(s.clone, 'config', '--local', 'push.autoSetupRemote'), 'true');
    assert.equal(git(s.clone, 'config', '--local', 'branch.feat/csv-export.remote'), 'origin');
    assert.equal(
      git(s.clone, 'config', '--local', 'branch.feat/csv-export.merge'),
      'refs/heads/feat/csv-export',
    );

    // The clone is on feat/csv-export from origin/trunk.
    assert.equal(git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/csv-export');
    assert.equal(git(worktree, 'rev-parse', 'HEAD'), git(s.bare, 'rev-parse', 'refs/heads/trunk'));

    // The lead's state file.
    const leadFile = join(worktree, STATE_FILE);
    assert.equal(statSync(leadFile).mode & 0o777, 0o600);
    const { data } = readSettings(leadFile);
    assert.deepEqual(data, {
      role: 'lead',
      factory_url: s.f.url,
      card_id: 'card_1',
      lead_id: 'lead_1',
      key: LEAD_KEY,
      label: 'lead:csv-export',
      branch: 'feat/csv-export',
      repo: 'o/r',
      default_branch: 'trunk',
      plan_first: false,
      status: 'planning',
      tmux_session: 'af-csv-export',
      orchestrator_dir: s.orchestratorDir,
    });

    // The lead's sandbox settings.
    const settingsFile = join(worktree, '.claude', 'settings.local.json');
    assert.equal(statSync(settingsFile).mode & 0o777, 0o600);
    const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
    assert.deepEqual(
      settings,
      leadSettings({ factoryHost: '127.0.0.1', extraDomains: ['*.ytimg.com'], home: s.home }),
    );
    // The same settings in a launcher-owned file outside the lead's folder, which the lead's
    // claude starts with (--settings ranks above the folder's own settings files).
    const ownedFile = join(s.dataDir, 'leads', 'lead_1.settings.json');
    assert.equal(statSync(ownedFile).mode & 0o777, 0o600);
    assert.equal(statSync(join(s.dataDir, 'leads')).mode & 0o777, 0o700);
    assert.deepEqual(JSON.parse(readFileSync(ownedFile, 'utf8')), settings);

    // Excluded from git, so the clone stays clean.
    const exclude = readFileSync(join(s.clone, '.git', 'info', 'exclude'), 'utf8').split('\n');
    assert.ok(exclude.includes('.claude/*.local.md'));
    assert.ok(exclude.includes('.claude/settings.local.json'));
    assert.equal(git(worktree, 'status', '--porcelain'), '');

    // The orchestrator's index of leads.
    const index = JSON.parse(
      readFileSync(join(s.orchestratorDir, '.claude', 'agent-factory', 'leads.json'), 'utf8'),
    );
    assert.deepEqual(index, [worktree]);

    // tmux, last, with the first prompt as one argv entry.
    const tmux = s.calls.filter((c) => c.cmd === 'tmux' && c.args[0] === 'new-session');
    assert.equal(tmux.length, 1);
    assert.deepEqual(tmux[0].args, [
      'new-session',
      '-d',
      '-s',
      'af-csv-export',
      '-c',
      worktree,
      ...leadEnvArgs(s.dataDir),
      'claude',
      ...settingsArg(s.dataDir),
      '--permission-mode',
      'auto',
      'You are a factory lead. Run /agent-factory:lead.',
    ]);
    assert.equal(s.calls.at(-1), tmux[0]);

    // Every git call ignores global and system config.
    for (const c of s.calls.filter((x) => x.cmd === 'git')) {
      assert.equal(c.opts.env?.GIT_CONFIG_GLOBAL, '/dev/null', c.args.join(' '));
      assert.equal(c.opts.env?.GIT_CONFIG_NOSYSTEM, '1', c.args.join(' '));
    }
  } finally {
    await s.f.close();
  }
});

test('no key or token appears in any argv', async () => {
  const s = await setup();
  try {
    const out = await launch(s);
    assert.ok(s.calls.length > 0);
    for (const c of s.calls) {
      const argv = [c.cmd, ...c.args].join('\n');
      for (const secret of SECRETS)
        assert.equal(argv.includes(secret), false, `${secret} in ${c.cmd} ${c.args.join(' ')}`);
    }
    // Nor in the clone's git config, nor in the result.
    const config = readFileSync(join(s.clone, '.git', 'config'), 'utf8');
    for (const secret of SECRETS) {
      assert.equal(config.includes(secret), false);
      assert.equal(JSON.stringify(out).includes(secret), false);
    }
    // The launcher's own fetches authenticated as the lead, through the environment.
    const fetch = s.calls.find((c) => c.cmd === 'git' && c.args.includes('fetch'));
    const env = fetch.opts.env;
    assert.deepEqual(envConfig(env), [
      ...LAUNCHER_GIT_CONFIG,
      [
        'http.https://github.com/.extraHeader',
        `Authorization: Basic ${Buffer.from(`x-access-token:${GH_TOKEN}`).toString('base64')}`,
      ],
    ]);
  } finally {
    await s.f.close();
  }
});

// Async on purpose: the fake Factory lives in this process.
const run = (cmd, args, { cwd, env, input = '' }) =>
  new Promise((resolve) => {
    const c = spawn(cmd, args, { cwd, env });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => (stdout += d));
    c.stderr.on('data', (d) => (stderr += d));
    c.on('close', (status) => resolve({ status, stdout, stderr }));
    c.stdin.end(input);
  });

test('factory clone ignores global credential helpers', async () => {
  const s = await setup();
  try {
    // The person's global git config has a helper that would hand out their credentials.
    const record = join(s.root, 'person-helper-ran');
    const personHelper = join(s.root, 'person-helper');
    writeFileSync(
      personHelper,
      `#!/bin/sh\necho ran >> '${record}'\necho username=person\necho password=PERSONPASSWORD\n`,
    );
    chmodSync(personHelper, 0o755);
    writeFileSync(join(s.home, '.gitconfig'), `[credential]\n\thelper = ${personHelper}\n`);

    const { worktree } = await launch(s);
    assert.equal(existsSync(record), false);

    // Later, the lead's own git in its worktree (the person's HOME, no overrides) asks for
    // github.com credentials: only the factory helper answers, with the lead's token.
    const env = { ...process.env, HOME: s.home, GIT_TERMINAL_PROMPT: '0' };
    delete env.GIT_CONFIG_GLOBAL;
    delete env.GIT_CONFIG_NOSYSTEM;
    for (const k of Object.keys(env)) if (k.startsWith('GIT_CONFIG_')) delete env[k];
    const r = await run('git', ['credential', 'fill'], {
      cwd: worktree,
      env,
      input: 'protocol=https\nhost=github.com\n\n',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^username=x-access-token$/m);
    assert.match(r.stdout, new RegExp(`^password=${GH_TOKEN}$`, 'm'));
    assert.equal(existsSync(record), false);
  } finally {
    await s.f.close();
  }
});

test('picks a free suffix: an existing lead folder', async () => {
  const s = await setup();
  try {
    mkdirSync(s.clone, { recursive: true });
    const out = await launch(s);
    assert.equal(out.tmuxSession, 'af-csv-export-2');
    assert.equal(out.label, 'lead:csv-export-2');
    assert.deepEqual(
      s.registered.map((r) => r.feature),
      ['csv-export-2'],
    );
    assert.equal(s.registered[0].branch, 'feat/csv-export-2');
    assert.equal(git(out.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/csv-export-2');
  } finally {
    await s.f.close();
  }
});

test('picks a free suffix: a running tmux session', async () => {
  const s = await setup();
  try {
    s.sessions.add('af-csv-export');
    const out = await launch(s);
    assert.equal(out.tmuxSession, 'af-csv-export-2');
    assert.deepEqual(
      s.registered.map((r) => r.feature),
      ['csv-export-2'],
    );
  } finally {
    await s.f.close();
  }
});

test('picks a free suffix: a label conflict from Factory', async () => {
  const s = await setup({
    register: (input) =>
      input.feature === 'csv-export'
        ? {
            error: {
              code: 'conflict',
              message: 'The label lead:csv-export is already in use in o/r.',
            },
          }
        : null,
  });
  try {
    const out = await launch(s);
    assert.deepEqual(
      s.registered.map((r) => r.feature),
      ['csv-export', 'csv-export-2'],
    );
    assert.equal(out.label, 'lead:csv-export-2');
    assert.equal(out.tmuxSession, 'af-csv-export-2');
  } finally {
    await s.f.close();
  }
});

test('gives up after 5 label conflicts, and fails on any other conflict', async () => {
  const s = await setup({
    register: () => ({ error: { code: 'conflict', message: 'The label is already in use.' } }),
  });
  try {
    await assert.rejects(launch(s), /label/);
    assert.equal(s.registered.length, 5);
    assert.equal(
      s.calls.some((c) => c.cmd === 'tmux' && c.args[0] === 'new-session'),
      false,
    );
  } finally {
    await s.f.close();
  }
  const t = await setup({
    register: () => ({ error: { code: 'conflict', message: 'This card already has a lead.' } }),
  });
  try {
    await assert.rejects(launch(t), /already has a lead/);
    assert.equal(t.registered.length, 1);
  } finally {
    await t.f.close();
  }
});

test('adopting a PR registers with prNumber and checks out the PR branch', async () => {
  const s = await setup({
    card: { source: 'pr', sourceNumber: 7, pull: { number: 7, labels: ['plan-first'] } },
  });
  try {
    const out = await launch(s);
    assert.equal(s.registered[0].prNumber, 7);
    assert.equal(git(out.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fix-thing');
    assert.equal(
      git(out.worktree, 'rev-parse', 'HEAD'),
      git(s.bare, 'rev-parse', 'refs/heads/fix-thing'),
    );
    assert.equal(git(out.worktree, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/fix-thing');
    const { data } = readSettings(join(out.worktree, STATE_FILE));
    assert.equal(data.pr_number, 7);
    assert.equal(data.branch, 'fix-thing');
    assert.equal(data.plan_first, true);
    assert.equal(data.default_branch, 'trunk');
  } finally {
    await s.f.close();
  }
});

test('lead settings deny force-push, merge and ready, and allow the Factory host', () => {
  const s = leadSettings({
    factoryHost: 'factory.example',
    extraDomains: ['*.ytimg.com'],
    home: '/h',
  });
  assert.deepEqual(s, {
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      network: {
        allowedDomains: [
          'github.com',
          'api.github.com',
          '*.githubusercontent.com',
          'registry.npmjs.org',
          'factory.example',
          '*.ytimg.com',
        ],
      },
      filesystem: {
        allowWrite: ['/h/.npm'],
        denyRead: [
          '/h/.config/gh',
          '/h/.git-credentials',
          '/h/.ssh',
          '/h/.netrc',
          '/h/.config/git',
          '/h/.gitconfig',
        ],
      },
    },
    permissions: {
      deny: [
        'Bash(git push --force*)',
        'Bash(git push --force-with-lease*)',
        'Bash(git push -f*)',
        'Bash(git push * --force*)',
        'Bash(git push * -f*)',
        'Bash(git push * +*)',
        'Bash(gh pr merge*)',
        'Bash(gh pr ready*)',
        'Bash(*gh-factory* pr merge*)',
        'Bash(*gh-factory* pr ready*)',
        'Read(~/.ssh/**)',
        'Read(~/.config/gh/**)',
        'Read(~/.git-credentials)',
        'Read(~/.netrc)',
        'Read(~/.config/git/**)',
        'Read(~/.gitconfig)',
      ],
    },
  });
  // No duplicates, and no extra domains by default.
  const t = leadSettings({ factoryHost: 'github.com', home: '/h' });
  assert.deepEqual(t.sandbox.network.allowedDomains, [
    'github.com',
    'api.github.com',
    '*.githubusercontent.com',
    'registry.npmjs.org',
  ]);
  // Docker leaves the sandbox only when the repo file asks for it.
  assert.deepEqual(
    leadSettings({ factoryHost: 'f', home: '/h', docker: true }).sandbox.excludedCommands,
    ['docker *', 'docker compose *'],
  );
  assert.equal(
    'excludedCommands' in leadSettings({ factoryHost: 'f', home: '/h', docker: 'yes' }).sandbox,
    false,
  );
});

test('a repo file with docker: true lets the lead run Docker outside the sandbox', async () => {
  const s = await setup();
  try {
    const src = join(s.root, 'src');
    writeFileSync(join(src, '.claude', 'agent-factory.md'), '---\ndocker: true\n---\n');
    git(src, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', 'docker');
    git(src, 'push', '-q', s.bare, 'trunk');
    const { worktree } = await launch(s);
    const settings = JSON.parse(
      readFileSync(join(worktree, '.claude', 'settings.local.json'), 'utf8'),
    );
    assert.deepEqual(settings.sandbox.excludedCommands, ['docker *', 'docker compose *']);
  } finally {
    await s.f.close();
  }
});

// A lead folder listed in an orchestrator's index, with a fake tmux (`alive` decides
// has-session) and a fake Factory whose cards.get answers `card` (changeable).
async function standaloneLead({
  card = { id: 'card_1', lane: 'building', lead: { id: 'lead_1', state: 'active' } },
} = {}) {
  const root = tmp();
  const worktree = join(root, 'clones', 'o', 'r', 'af-x');
  mkdirSync(join(worktree, '.git'), { recursive: true });
  writeFileSync(join(worktree, '.git', 'config'), '[core]\n\tbare = false\n');
  const orchestratorDir = join(root, 'orc');
  writeSettings(join(orchestratorDir, STATE_FILE), {
    role: 'orchestrator',
    clones_dir: join(root, 'clones'),
    trust_clones: true,
  });
  mkdirSync(join(orchestratorDir, '.claude', 'agent-factory'), { recursive: true });
  writeFileSync(
    join(orchestratorDir, '.claude', 'agent-factory', 'leads.json'),
    JSON.stringify([worktree]),
  );
  writeSettings(join(worktree, STATE_FILE), {
    role: 'lead',
    lead_id: 'lead_1',
    key: LEAD_KEY,
    card_id: 'card_1',
    repo: 'o/r',
    tmux_session: 'af-x',
    status: 'building',
    orchestrator_dir: orchestratorDir,
  });
  const state = { card, alive: false };
  const f = await startFakeFactory({
    'cards.get': () => state.card,
    'cards.move': (input) => ({ id: input.cardId, lane: input.lane }),
  });
  const dataDir = join(root, 'data');
  mkdirSync(dataDir);
  writeFileSync(
    join(dataDir, 'credentials.json'),
    JSON.stringify({ factoryUrl: f.url, token: PAT }),
  );
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push({ cmd, args });
    if (args[0] === 'has-session' && !state.alive) throw new Error('no session');
    return { stdout: '' };
  };
  const relaunch = (now, extra = {}) =>
    relaunchLead({
      worktree,
      orchestratorDir,
      pluginRoot: PLUGIN_ROOT,
      dataDir,
      exec,
      home: root,
      claudeConfigDir: null,
      now,
      ...extra,
    });
  const starts = () => calls.filter((c) => c.args[0] === 'new-session');
  return {
    root,
    worktree,
    orchestratorDir,
    dataDir,
    f,
    state,
    calls,
    exec,
    relaunch,
    starts,
    configDir: join(root, '.claude'),
  };
}

test('relaunch continues the conversation with the resume prompt, and refuses after two relaunches within an hour', async () => {
  const l = await standaloneLead();
  try {
    fakeConversation(l.configDir, l.worktree);
    const t0 = Date.parse('2026-12-13T10:00:00Z');
    const first = await l.relaunch(t0);
    assert.deepEqual(first, {
      tmuxSession: 'af-x',
      relaunched: true,
      crashedTwice: false,
      fresh: false,
      leadState: 'active',
    });
    // The resume prompt is the positional argument of `claude --continue`: no keys are typed.
    assert.deepEqual(l.starts()[0].args, [
      'new-session',
      '-d',
      '-s',
      'af-x',
      '-c',
      l.worktree,
      ...leadEnvArgs(l.dataDir),
      'claude',
      ...settingsArg(l.dataDir),
      '--continue',
      '--permission-mode',
      'auto',
      'You were restarted. Run /agent-factory:lead to resume.',
    ]);
    assert.equal(
      l.calls.some((c) => c.args[0] === 'send-keys'),
      false,
    );
    assert.deepEqual(readSettings(join(l.worktree, STATE_FILE)).data.relaunches, [
      '2026-12-13T10:00:00.000Z',
    ]);
    // The launcher-owned settings file is written again when it is missing.
    assert.equal(statSync(join(l.dataDir, 'leads', 'lead_1.settings.json')).mode & 0o777, 0o600);

    // A session that is still running is left alone.
    l.state.alive = true;
    assert.deepEqual(await l.relaunch(t0 + 60_000), {
      tmuxSession: 'af-x',
      relaunched: false,
      crashedTwice: false,
    });
    assert.equal(l.starts().length, 1);
    l.state.alive = false;

    // Second crash within the hour: nothing starts, and the attempt is not recorded.
    const second = await l.relaunch(t0 + 30 * 60_000);
    // The card's id and lane come with it, so the orchestrator can block the card without reading
    // the lead's file (which holds the lead's key).
    assert.deepEqual(second, {
      tmuxSession: 'af-x',
      relaunched: false,
      crashedTwice: true,
      leadState: 'active',
      cardId: 'card_1',
      lane: 'building',
    });
    assert.equal(l.starts().length, 1);
    assert.deepEqual(readSettings(join(l.worktree, STATE_FILE)).data.relaunches, [
      '2026-12-13T10:00:00.000Z',
    ]);
    // The rest of the lead file is kept.
    assert.equal(readSettings(join(l.worktree, STATE_FILE)).data.key, LEAD_KEY);

    // A crash, then a recovery: once the hour since the last real relaunch is over, the lead
    // starts again, even though the orchestrator asked every 30 minutes in between.
    // The card id is Factory's, not the lead file's.
    l.state.card = { ...l.state.card, id: 'card_from_factory' };
    const third = await l.relaunch(t0 + 59 * 60_000);
    assert.equal(third.crashedTwice, true);
    assert.equal(third.cardId, 'card_from_factory');
    const later = await l.relaunch(t0 + 61 * 60_000);
    assert.equal(later.relaunched, true);
    assert.equal(l.starts().length, 2);
  } finally {
    await l.f.close();
  }
});

test('relaunch starts a lead with no conversation afresh, with the first prompt, and that is no crash', async () => {
  const l = await standaloneLead();
  try {
    const t0 = Date.parse('2026-12-13T10:00:00Z');
    for (const at of [t0, t0 + 10 * 60_000]) {
      const out = await l.relaunch(at);
      assert.deepEqual(out, {
        tmuxSession: 'af-x',
        relaunched: true,
        crashedTwice: false,
        fresh: true,
        leadState: 'active',
      });
    }
    assert.deepEqual(l.starts().at(-1).args, [
      'new-session',
      '-d',
      '-s',
      'af-x',
      '-c',
      l.worktree,
      ...leadEnvArgs(l.dataDir),
      'claude',
      ...settingsArg(l.dataDir),
      '--permission-mode',
      'auto',
      'You are a factory lead. Run /agent-factory:lead.',
    ]);
    assert.equal(readSettings(join(l.worktree, STATE_FILE)).data.relaunches, undefined);
  } finally {
    await l.f.close();
  }
});

test("relaunch starts only a lead that is its card's active lead", async () => {
  const l = await standaloneLead();
  try {
    fakeConversation(l.configDir, l.worktree);
    const t0 = Date.parse('2026-12-13T10:00:00Z');
    // Parked: its PR was closed. Not relaunched, however its card's lane reads.
    l.state.card = { id: 'card_1', lane: 'closed', lead: { id: 'lead_1', state: 'parked' } };
    assert.deepEqual(await l.relaunch(t0), {
      tmuxSession: 'af-x',
      relaunched: false,
      crashedTwice: false,
      leadState: 'parked',
    });
    // Retired: a person removed it, and the card has another lead now (or none).
    for (const card of [
      { id: 'card_1', lane: 'building', lead: { id: 'lead_2', state: 'active' } },
      { id: 'card_1', lane: 'requested', lead: null },
      { id: 'card_1', lane: 'merged', lead: { id: 'lead_1', state: 'retired' } },
    ]) {
      l.state.card = card;
      assert.deepEqual(await l.relaunch(t0), {
        tmuxSession: 'af-x',
        relaunched: false,
        crashedTwice: false,
        leadState: 'retired',
      });
    }
    assert.equal(l.starts().length, 0);
    assert.equal(readSettings(join(l.worktree, STATE_FILE)).data.relaunches, undefined);
    // Reopened: the PR came back, the card is building and the lead active again.
    l.state.card = { id: 'card_1', lane: 'building', lead: { id: 'lead_1', state: 'active' } };
    assert.equal((await l.relaunch(t0)).relaunched, true);
    assert.equal(l.starts().length, 1);
    // Factory asked with the person's token for the lead's card.
    assert.deepEqual(
      l.f.calls.filter((c) => c.op === 'cards.get').map((c) => c.input),
      Array(5).fill({ cardId: 'card_1' }),
    );
  } finally {
    await l.f.close();
  }
});

test('a relative clones_dir is resolved against the orchestrator folder', async () => {
  const l = await standaloneLead();
  try {
    writeSettings(join(l.orchestratorDir, STATE_FILE), {
      role: 'orchestrator',
      clones_dir: '../clones',
      trust_clones: true,
    });
    assert.equal((await l.relaunch(Date.now())).relaunched, true);
    const s = await setup();
    try {
      const orcFile = join(s.orchestratorDir, STATE_FILE);
      const orc = readSettings(orcFile);
      writeSettings(orcFile, { ...orc.data, clones_dir: 'my-clones' }, orc.body);
      const { worktree } = await launch(s);
      assert.equal(worktree, join(s.orchestratorDir, 'my-clones', 'o', 'r', 'af-csv-export'));
    } finally {
      await s.f.close();
    }
  } finally {
    await l.f.close();
  }
});

test('the CLI exits 1 with a message on bad input', async () => {
  const s = await setup();
  try {
    const script = join(PLUGIN_ROOT, 'scripts', 'launch-lead.mjs');
    const r = await run(process.execPath, [script, s.orchestratorDir, 'card_1', 'Bad Name!'], {
      cwd: s.root,
      env: { ...process.env, CLAUDE_PLUGIN_DATA: s.dataDir },
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /feature/);
    assert.equal(r.stdout, '');
    const usage = await run(process.execPath, [script], { cwd: s.root, env: process.env });
    assert.equal(usage.status, 1);
    assert.match(usage.stderr, /usage/i);
  } finally {
    await s.f.close();
  }
});

// What the tmux pane command's `env` does before `claude`: { unset: [...], set: {...} }.
function sessionEnv(args) {
  const from = args.indexOf('env') + 1;
  const to = args.indexOf('claude');
  assert.ok(from > 0 && to > from, args.join(' '));
  const unset = [];
  const set = {};
  const parts = args.slice(from, to);
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === '-u') unset.push(parts[++i]);
    else {
      const [k, v] = parts[i].split(/=(.*)/s);
      set[k] = v;
    }
  }
  return { unset, set };
}
// Applies a sessionEnv to an environment, as `env` would.
function applySessionEnv(base, { unset, set }) {
  const env = { ...base };
  for (const k of unset) delete env[k];
  return { ...env, ...set };
}

test("the lead session ignores the person's git identity and url rewrites", async () => {
  const s = await setup();
  try {
    // The person's global config: their name, and a rewrite of github.com to somewhere else.
    writeFileSync(
      join(s.home, '.gitconfig'),
      '[user]\n\tname = Person\n\temail = person@example.com\n[url "/elsewhere/"]\n\tinsteadOf = https://github.com/\n',
    );
    const { worktree } = await launch(s);
    const start = s.calls.find((c) => c.cmd === 'tmux' && c.args[0] === 'new-session');
    const session = sessionEnv(start.args);
    assert.deepEqual(session.set, {
      GIT_ASKPASS: '',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GH_CONFIG_DIR: join(s.dataDir, 'gh-empty'),
      AGENT_FACTORY_LEAD: '1',
    });

    // git as the lead session runs it: the person's HOME, plus the session's env.
    const env = applySessionEnv({ ...process.env, HOME: s.home }, session);
    for (const k of Object.keys(env)) if (/^GIT_CONFIG_(KEY_|VALUE_)/.test(k)) delete env[k];
    const leadGit = (...args) =>
      execFileSync('git', args, { cwd: worktree, encoding: 'utf8', env }).trim();
    leadGit('commit', '-q', '--allow-empty', '-m', 'work');
    assert.equal(
      leadGit('log', '-1', '--format=%an <%ae>|%cn <%ce>'),
      'test-factory[bot] <4242+test-factory[bot]@users.noreply.github.com>|test-factory[bot] <4242+test-factory[bot]@users.noreply.github.com>',
    );
    assert.equal(leadGit('ls-remote', '--get-url', 'origin'), 'https://github.com/o/r.git');
    // A plain `git push` publishes the new branch under its own name (GitHub stood in for by the
    // bare repo, and no credential needed for a local path).
    const pushEnv = {
      ...env,
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: `url.${s.bare}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/o/r.git',
      GIT_CONFIG_KEY_1: 'protocol.file.allow',
      GIT_CONFIG_VALUE_1: 'always',
    };
    execFileSync('git', ['push', '-q'], { cwd: worktree, env: pushEnv, stdio: 'ignore' });
    assert.equal(
      git(s.bare, 'rev-parse', 'refs/heads/feat/csv-export'),
      leadGit('rev-parse', 'HEAD'),
    );
    // Without the session's env, the person's rewrite would have applied (the check is live).
    const personEnv = { ...env };
    delete personEnv.GIT_CONFIG_GLOBAL;
    delete personEnv.GIT_CONFIG_NOSYSTEM;
    assert.equal(
      execFileSync('git', ['ls-remote', '--get-url', 'origin'], {
        cwd: worktree,
        encoding: 'utf8',
        env: personEnv,
      }).trim(),
      '/elsewhere/o/r.git',
    );
  } finally {
    await s.f.close();
  }
});

test('a failure after register blocks the card with the lead key', async () => {
  const s = await setup();
  s.f.setHandler('cards.move', (input) => {
    s.moved = input;
    return { id: input.cardId, lane: 'blocked' };
  });
  const realExec = s.exec;
  s.exec = async (cmd, args, opts) => {
    if (cmd === 'git' && args.includes('fetch')) {
      s.calls.push({ cmd, args: [...args], opts });
      throw new Error('fatal: unable to access the remote');
    }
    return realExec(cmd, args, opts);
  };
  try {
    await assert.rejects(
      launch(s),
      (e) =>
        /unable to access/.test(e.message) &&
        /launch failed: fetching/.test(e.message) &&
        /blocked/.test(e.message),
    );
    assert.deepEqual(s.moved, {
      agent: { leadId: 'lead_1', key: LEAD_KEY },
      cardId: 'card_1',
      lane: 'blocked',
      reason: 'launch failed: fetching',
    });
    assert.equal(
      s.calls.some((c) => c.cmd === 'tmux' && c.args[0] === 'new-session'),
      false,
    );
    for (const secret of SECRETS) assert.equal(s.moved.reason.includes(secret), false);
  } finally {
    await s.f.close();
  }
});

for (const [name, handlers] of [
  [
    'Factory names no App',
    {
      'GET /api/capabilities': () => ({
        body: { ok: true, data: { github: false, appSlug: null } },
      }),
    },
  ],
  [
    'the slug is malformed',
    {
      'GET /api/capabilities': () => ({
        body: { ok: true, data: { github: true, appSlug: 'x/../y' } },
      }),
    },
  ],
  [
    'GitHub has no such bot',
    { 'GET /users/test-factory[bot]': () => ({ status: 404, body: { message: 'Not Found' } }) },
  ],
  [
    'GitHub answers with a user that is not a bot',
    {
      'GET /users/test-factory[bot]': () => ({
        body: { login: 'test-factory[bot]', id: 7, type: 'User' },
      }),
    },
  ],
]) {
  test(`launch blocks the card when the App's bot account can't be found: ${name}`, async () => {
    const s = await setup();
    for (const [op, fn] of Object.entries(handlers)) s.f.setHandler(op, fn);
    try {
      await assert.rejects(launch(s), /launch failed: finding the App's bot account/);
      const move = s.moves.at(-1);
      assert.equal(move.lane, 'blocked');
      assert.match(move.reason, /finding the App's bot account/);
      // Nothing was cloned with a guessed commit author: the lookup comes before the clone.
      assert.equal(existsSync(s.clone), false);
    } finally {
      await s.f.close();
    }
  });
}

test("launch blocks the card with Factory's reason when github.token is forbidden", async () => {
  const s = await setup();
  const message =
    'o/r is not protected: no ruleset on main. Add a ruleset on its default branch that requires at least one approving review, dismisses stale approvals (or requires approval of the last push), and that the Factory App cannot bypass.';
  s.f.setHandler('github.token', () => ({ error: { code: 'forbidden', message } }));
  try {
    await assert.rejects(
      launch(s),
      (e) =>
        e.message.includes(message) &&
        /blocked/.test(e.message) &&
        !/launch failed/.test(e.message),
    );
    const move = s.moves.at(-1);
    assert.equal(move.lane, 'blocked');
    assert.equal(move.reason, message);
    assert.equal(
      s.calls.some((c) => c.cmd === 'tmux' && c.args[0] === 'new-session'),
      false,
    );
  } finally {
    await s.f.close();
  }
});

test('a failure to block the card is reported, not thrown over the original error', async () => {
  const s = await setup();
  s.f.setHandler('cards.move', () => ({ error: { code: 'bad_request', message: 'nope' } }));
  s.f.setHandler('github.token', () => ({
    error: { code: 'unavailable', message: 'GitHub is down' },
  }));
  try {
    await assert.rejects(
      launch(s),
      (e) =>
        /GitHub is down/.test(e.message) &&
        /launch failed: getting a GitHub token/.test(e.message) &&
        /could not block the card either: bad_request/.test(e.message),
    );
    assert.equal(s.f.calls.filter((c) => c.op === 'cards.move').length, 1);
  } finally {
    await s.f.close();
  }
});

test("relaunch points the clone's credential helper at the current plugin root", async () => {
  const s = await setup();
  try {
    const { worktree, tmuxSession } = await launch(s);
    s.sessions.delete(tmuxSession);
    const newRoot = join(s.root, 'plugin-v2');
    const newData = join(s.root, 'data-v2');
    mkdirSync(newData);
    writeFileSync(
      join(newData, 'credentials.json'),
      readFileSync(join(s.dataDir, 'credentials.json')),
    );
    const out = await relaunchLead({
      worktree,
      orchestratorDir: s.orchestratorDir,
      pluginRoot: newRoot,
      dataDir: newData,
      exec: s.exec,
      home: s.home,
      claudeConfigDir: null,
      now: Date.now(),
    });
    assert.equal(out.relaunched, true);
    const helpers = execFileSync('git', ['config', '--local', '--get-all', 'credential.helper'], {
      cwd: s.clone,
      encoding: 'utf8',
      env: cleanGitEnv(),
    })
      .replace(/\n$/, '')
      .split('\n');
    assert.deepEqual(helpers, [
      '',
      `!env -u NO_PROXY -u no_proxy node --use-env-proxy '${join(newRoot, 'scripts', 'git-credential-factory')}' '${newData}'`,
    ]);
    // Relaunch edits a copy of the config file: it never runs git in the lead's clone.
    const relaunchGit = s.calls
      .slice(s.calls.findIndex((c) => c.cmd === 'tmux' && c.args[0] === 'new-session') + 1)
      .filter((c) => c.cmd === 'git');
    assert.ok(relaunchGit.length > 0);
    for (const c of relaunchGit) {
      assert.equal(c.args[0], 'config');
      assert.equal(c.args[1], '--file');
      assert.equal(c.args[2].startsWith(worktree), false);
      assert.equal(String(c.opts.cwd ?? '').startsWith(worktree), false);
      assert.equal(c.opts.env?.GIT_CONFIG_GLOBAL, '/dev/null');
    }
  } finally {
    await s.f.close();
  }
});

const claudeJson = (s) => join(s.home, '.claude.json');
const tmuxStarted = (s) => s.calls.some((c) => c.cmd === 'tmux' && c.args[0] === 'new-session');
const TRUST_REASON = (clone) => `trust needed: run \`claude\` once in ${clone}, accept, then /exit`;

test('trust_clones true trusts the clone in ~/.claude.json, keeping every other key and the mode', async () => {
  const s = await setup({ trustClones: true });
  try {
    const before = {
      numStartups: 7,
      theme: 'dark',
      projects: { '/home/me/app': { hasTrustDialogAccepted: true, allowedTools: ['x'] } },
    };
    writeFileSync(claudeJson(s), JSON.stringify(before), { mode: 0o640 });
    chmodSync(claudeJson(s), 0o640);
    await launch(s);
    const after = JSON.parse(readFileSync(claudeJson(s), 'utf8'));
    assert.deepEqual(after, {
      ...before,
      projects: { ...before.projects, [s.clone]: { hasTrustDialogAccepted: true } },
    });
    assert.equal(statSync(claudeJson(s)).mode & 0o777, 0o640);
    // Only the clone's own path, which is inside clones_dir.
    const added = Object.keys(after.projects).filter((k) => !(k in before.projects));
    assert.deepEqual(added, [s.clone]);
    assert.ok(added[0].startsWith(join(s.root, 'clones') + '/'));
    assert.ok(tmuxStarted(s));
    assert.deepEqual(s.moves, []);
  } finally {
    await s.f.close();
  }
});

test('trust_clones true creates ~/.claude.json when missing', async () => {
  const s = await setup({ trustClones: true });
  try {
    await launch(s);
    assert.deepEqual(JSON.parse(readFileSync(claudeJson(s), 'utf8')), {
      projects: { [s.clone]: { hasTrustDialogAccepted: true } },
    });
    assert.equal(statSync(claudeJson(s)).mode & 0o777, 0o600);
  } finally {
    await s.f.close();
  }
});

test('ensureCloneTrust refuses a path outside clones_dir', () => {
  const home = tmp();
  assert.throws(
    () =>
      ensureCloneTrust({
        home,
        clone: '/elsewhere/o/r',
        clonesDir: join(home, 'clones'),
        grant: true,
      }),
    /not inside/,
  );
  assert.throws(
    () =>
      ensureCloneTrust({
        home,
        clone: join(home, 'clones'),
        clonesDir: join(home, 'clones'),
        grant: true,
      }),
    /not inside/,
  );
  assert.throws(
    () =>
      ensureCloneTrust({
        home,
        clone: join(home, 'clones-evil', 'o', 'r'),
        clonesDir: join(home, 'clones'),
        grant: true,
      }),
    /not inside/,
  );
  assert.equal(existsSync(join(home, '.claude.json')), false);
});

for (const [label, trustClones] of [
  ['false', false],
  ['missing', undefined],
]) {
  test(`trust_clones ${label} and an untrusted clone: the card is blocked and tmux never starts`, async () => {
    const s = await setup({ trustClones });
    try {
      writeFileSync(claudeJson(s), JSON.stringify({ theme: 'dark' }));
      await assert.rejects(launch(s), (e) => e.message.startsWith(TRUST_REASON(s.clone)));
      assert.deepEqual(s.moves, [
        {
          agent: { leadId: 'lead_1', key: LEAD_KEY },
          cardId: 'card_1',
          lane: 'blocked',
          reason: TRUST_REASON(s.clone),
        },
      ]);
      assert.equal(tmuxStarted(s), false);
      assert.deepEqual(JSON.parse(readFileSync(claudeJson(s), 'utf8')), { theme: 'dark' });
      // The lead is ready for a later relaunch: its clone and lead file exist.
      assert.ok(existsSync(join(s.clone, STATE_FILE)));
    } finally {
      await s.f.close();
    }
  });
}

test('trust_clones false and an already-trusted clone: launches', async () => {
  const s = await setup({ trustClones: false });
  try {
    const before = { projects: { [s.clone]: { hasTrustDialogAccepted: true } } };
    writeFileSync(claudeJson(s), JSON.stringify(before));
    await launch(s);
    assert.ok(tmuxStarted(s));
    assert.deepEqual(s.moves, []);
    assert.deepEqual(JSON.parse(readFileSync(claudeJson(s), 'utf8')), before);
  } finally {
    await s.f.close();
  }
});

test('an unparsable ~/.claude.json is left untouched and counts as untrusted', async () => {
  const s = await setup({ trustClones: true });
  try {
    writeFileSync(claudeJson(s), '{ not json');
    await assert.rejects(launch(s), (e) => e.message.startsWith(TRUST_REASON(s.clone)));
    assert.equal(readFileSync(claudeJson(s), 'utf8'), '{ not json');
    assert.equal(tmuxStarted(s), false);
    assert.equal(s.moves.length, 1);
  } finally {
    await s.f.close();
  }
});

test('relaunch applies the same trust check', async () => {
  const s = await setup({ trustClones: false });
  try {
    writeFileSync(
      claudeJson(s),
      JSON.stringify({ projects: { [s.clone]: { hasTrustDialogAccepted: true } } }),
    );
    const { worktree, tmuxSession } = await launch(s);
    s.sessions.delete(tmuxSession);
    // The person withdrew trust: relaunch blocks the card and starts nothing.
    writeFileSync(claudeJson(s), JSON.stringify({ projects: {} }));
    const starts = () =>
      s.calls.filter((c) => c.cmd === 'tmux' && c.args[0] === 'new-session').length;
    await assert.rejects(
      relaunchLead({
        worktree,
        orchestratorDir: s.orchestratorDir,
        pluginRoot: PLUGIN_ROOT,
        dataDir: s.dataDir,
        exec: s.exec,
        home: s.home,
        claudeConfigDir: null,
      }),
      (e) => e.message.startsWith(TRUST_REASON(s.clone)),
    );
    assert.equal(starts(), 1);
    assert.deepEqual(s.moves, [
      {
        agent: { leadId: 'lead_1', key: LEAD_KEY },
        cardId: 'card_1',
        lane: 'blocked',
        reason: TRUST_REASON(s.clone),
      },
    ]);
    assert.deepEqual(JSON.parse(readFileSync(claudeJson(s), 'utf8')), { projects: {} });
    // Trusted again: relaunch starts it.
    writeFileSync(
      claudeJson(s),
      JSON.stringify({ projects: { [s.clone]: { hasTrustDialogAccepted: true } } }),
    );
    const out = await relaunchLead({
      worktree,
      orchestratorDir: s.orchestratorDir,
      pluginRoot: PLUGIN_ROOT,
      dataDir: s.dataDir,
      exec: s.exec,
      home: s.home,
      claudeConfigDir: null,
    });
    assert.equal(out.relaunched, true);
    assert.equal(starts(), 2);
  } finally {
    await s.f.close();
  }
});

test("the person's askpass, SSH agent and tokens never reach the launcher's git or the lead session", async () => {
  const s = await setup();
  const record = join(s.root, 'askpass-ran');
  const askpass = join(s.root, 'askpass');
  writeFileSync(askpass, `#!/bin/sh\necho "$1" >> '${record}'\necho PERSONSECRET\n`);
  chmodSync(askpass, 0o755);
  const personVars = {
    GIT_ASKPASS: askpass,
    SSH_ASKPASS: askpass,
    SSH_AUTH_SOCK: '/tmp/person-agent.sock',
    GIT_SSH: 'ssh',
    GIT_SSH_COMMAND: 'ssh -i person',
    GH_TOKEN: 'gho_PERSON',
    GITHUB_TOKEN: 'ghp_PERSON',
    GH_ENTERPRISE_TOKEN: 'ent_PERSON',
    GITHUB_ENTERPRISE_TOKEN: 'ent2_PERSON',
    GIT_CONFIG_PARAMETERS: "'core.askpass'='" + askpass + "'",
    FACTORY_TOKEN: 'fpat_PERSON',
    FACTORY_URL: 'https://factory.example',
  };
  const saved = Object.fromEntries(Object.keys(personVars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, personVars);
  try {
    const { worktree } = await launch(s);
    // The launcher's git: none of the person's variables, an empty GIT_ASKPASS.
    const gitCalls = s.calls.filter((c) => c.cmd === 'git');
    assert.ok(gitCalls.length > 0);
    for (const c of gitCalls) {
      for (const k of PERSON_AUTH_VARS) {
        // The launcher's own config (and token header) is the only env config allowed.
        if (k === 'GIT_CONFIG_COUNT') {
          const keys = envConfig(c.opts.env).map(([key]) => key);
          assert.deepEqual(
            keys.slice(0, LAUNCHER_GIT_CONFIG.length),
            LAUNCHER_GIT_CONFIG.map(([key]) => key),
          );
          assert.ok(keys.length - LAUNCHER_GIT_CONFIG.length <= 1);
          // The token header, or the file transport for the one clone from the local cache.
          if (keys.length > LAUNCHER_GIT_CONFIG.length)
            assert.ok(
              ['http.https://github.com/.extraHeader', 'protocol.file.allow'].includes(keys.at(-1)),
            );
        } else assert.equal(k in c.opts.env, false, `${k} in env of git ${c.args.join(' ')}`);
      }
      assert.equal(c.opts.env.GIT_ASKPASS, '');
    }
    // A credential request no helper answers (not github.com), under the launcher's git env:
    // git fails without falling back to the person's askpass.
    const fetchEnv = gitCalls.find((c) => c.args.includes('fetch')).opts.env;
    const ask = (env) =>
      run('git', ['credential', 'fill'], {
        cwd: s.clone,
        env,
        input: 'protocol=https\nhost=example.com\n\n',
      });
    const r = await ask(fetchEnv);
    assert.notEqual(r.status, 0);
    assert.equal(existsSync(record), false);
    // The lead session's env blanks GIT_ASKPASS and unsets the rest: the same request fails too.
    const start = s.calls.find((c) => c.cmd === 'tmux' && c.args[0] === 'new-session');
    const session = sessionEnv(start.args);
    assert.deepEqual(session.unset, [
      ...PERSON_AUTH_VARS,
      ...GIT_LOCATION_VARS,
      ...GIT_TRACE_VARS,
      'CLAUDE_CONFIG_DIR',
    ]);
    const leadEnv = applySessionEnv(
      { ...process.env, HOME: s.home, GIT_TERMINAL_PROMPT: '0' },
      session,
    );
    const l = await run('git', ['credential', 'fill'], {
      cwd: worktree,
      env: leadEnv,
      input: 'protocol=https\nhost=example.com\n\n',
    });
    assert.notEqual(l.status, 0);
    assert.equal(existsSync(record), false);
    for (const k of PERSON_AUTH_VARS) assert.equal(k in leadEnv, false);
    // Control: with the person's GIT_ASKPASS left in place, git does run it (the check is live).
    const c = await ask({ ...fetchEnv, GIT_ASKPASS: askpass });
    assert.equal(c.status, 0);
    assert.equal(existsSync(record), true);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await s.f.close();
  }
});

test('relaunch takes trust and paths from the calling orchestrator, never the lead file', async () => {
  const s = await setup({ trustClones: false });
  try {
    writeFileSync(
      claudeJson(s),
      JSON.stringify({ projects: { [s.clone]: { hasTrustDialogAccepted: true } } }),
    );
    const { worktree, tmuxSession } = await launch(s);
    s.sessions.delete(tmuxSession);
    writeFileSync(claudeJson(s), JSON.stringify({ projects: {} }));
    // The lead points its file at an orchestrator of its own making that grants trust.
    const fakeOrc = join(s.root, 'fake-orc');
    writeSettings(join(fakeOrc, STATE_FILE), {
      role: 'orchestrator',
      clones_dir: join(s.root, 'clones'),
      trust_clones: true,
    });
    const leadFile = join(worktree, STATE_FILE);
    const lead = readSettings(leadFile);
    writeSettings(leadFile, { ...lead.data, orchestrator_dir: fakeOrc }, lead.body);
    const args = {
      worktree,
      orchestratorDir: s.orchestratorDir,
      pluginRoot: PLUGIN_ROOT,
      dataDir: s.dataDir,
      exec: s.exec,
      home: s.home,
      claudeConfigDir: null,
    };
    await assert.rejects(relaunchLead(args), (e) => e.message.startsWith(TRUST_REASON(s.clone)));
    assert.deepEqual(JSON.parse(readFileSync(claudeJson(s), 'utf8')), { projects: {} });
    const starts = () =>
      s.calls.filter((c) => c.cmd === 'tmux' && c.args[0] === 'new-session').length;
    assert.equal(starts(), 1);
    // A caller naming the lead's chosen orchestrator is refused: that one never listed it.
    await assert.rejects(
      relaunchLead({ ...args, orchestratorDir: fakeOrc }),
      /not a lead of the orchestrator/,
    );
    assert.deepEqual(JSON.parse(readFileSync(claudeJson(s), 'utf8')), { projects: {} });
    // A lead file naming a repo outside the clone layout is refused.
    for (const repo of ['../x', 'o/..', 'a/b/c', 'o/r.git', 'o/r.GIT', 'o.git/r']) {
      writeSettings(leadFile, { ...lead.data, repo }, lead.body);
      await assert.rejects(relaunchLead(args), /no usable repo/);
    }
    // A worktree not listed by the orchestrator is refused.
    await assert.rejects(
      relaunchLead({ ...args, worktree: join(s.repoDir, 'af-other') }),
      /not a lead of the orchestrator/,
    );
    assert.equal(starts(), 1);
  } finally {
    await s.f.close();
  }
});

test('~/.claude.json honours CLAUDE_CONFIG_DIR and keeps a symlink a symlink', () => {
  const home = tmp();
  const clonesDir = join(home, 'clones');
  const clone = join(clonesDir, 'o', 'r');
  // CLAUDE_CONFIG_DIR set: the file there, not in home.
  const configDir = join(home, 'cfg');
  mkdirSync(configDir);
  assert.equal(
    ensureCloneTrust({ home, clone, clonesDir, grant: true, claudeConfigDir: configDir }),
    true,
  );
  assert.deepEqual(JSON.parse(readFileSync(join(configDir, '.claude.json'), 'utf8')), {
    projects: { [clone]: { hasTrustDialogAccepted: true } },
  });
  assert.equal(existsSync(join(home, '.claude.json')), false);
  // A symlinked ~/.claude.json: the target is updated, the link stays.
  const target = join(home, 'dotfiles', 'claude.json');
  mkdirSync(dirname(target));
  writeFileSync(target, JSON.stringify({ theme: 'dark' }), { mode: 0o600 });
  symlinkSync(target, join(home, '.claude.json'));
  assert.equal(
    ensureCloneTrust({ home, clone, clonesDir, grant: true, claudeConfigDir: null }),
    true,
  );
  assert.equal(lstatSync(join(home, '.claude.json')).isSymbolicLink(), true);
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), {
    theme: 'dark',
    projects: { [clone]: { hasTrustDialogAccepted: true } },
  });
  assert.equal(
    ensureCloneTrust({ home, clone, clonesDir, grant: false, claudeConfigDir: null }),
    true,
  );
});

test("the lead session gets the launcher's CLAUDE_CONFIG_DIR and an empty gh config folder", async () => {
  const s = await setup();
  try {
    const configDir = join(s.root, 'claude-config');
    mkdirSync(configDir);
    const { worktree } = await launch(s, { claudeConfigDir: configDir });
    // Trust went to that config, and the lead's claude reads the same one.
    assert.equal(
      JSON.parse(readFileSync(join(configDir, '.claude.json'), 'utf8')).projects[s.clone]
        .hasTrustDialogAccepted,
      true,
    );
    assert.equal(existsSync(claudeJson(s)), false);
    const start = s.calls.find((c) => c.cmd === 'tmux' && c.args[0] === 'new-session');
    assert.deepEqual(
      start.args.slice(6, start.args.indexOf('claude')),
      leadEnvArgs(s.dataDir, configDir),
    );
    const session = sessionEnv(start.args);
    assert.equal(session.set.CLAUDE_CONFIG_DIR, configDir);
    assert.equal(session.unset.includes('CLAUDE_CONFIG_DIR'), false);
    // The empty gh folder exists, is private and empty.
    const gh = join(s.dataDir, 'gh-empty');
    assert.equal(session.set.GH_CONFIG_DIR, gh);
    assert.equal(statSync(gh).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(gh), []);
    // Relaunch carries the same choice.
    s.sessions.delete('af-csv-export');
    await relaunchLead({
      worktree,
      orchestratorDir: s.orchestratorDir,
      pluginRoot: PLUGIN_ROOT,
      dataDir: s.dataDir,
      exec: s.exec,
      home: s.home,
      claudeConfigDir: configDir,
    });
    const again = s.calls.filter((c) => c.cmd === 'tmux' && c.args[0] === 'new-session').at(-1);
    assert.deepEqual(
      again.args.slice(6, again.args.indexOf('claude')),
      leadEnvArgs(s.dataDir, configDir),
    );
  } finally {
    await s.f.close();
  }
});

test('a dangling ~/.claude.json symlink is written at its target and stays a link', () => {
  const home = tmp();
  const clonesDir = join(home, 'clones');
  const clone = join(clonesDir, 'o', 'r');
  const target = join(home, 'dotfiles', 'claude.json');
  mkdirSync(dirname(target));
  symlinkSync(target, join(home, '.claude.json'));
  assert.equal(
    ensureCloneTrust({ home, clone, clonesDir, grant: true, claudeConfigDir: null }),
    true,
  );
  assert.equal(lstatSync(join(home, '.claude.json')).isSymbolicLink(), true);
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), {
    projects: { [clone]: { hasTrustDialogAccepted: true } },
  });
});

test('anything a lead writes into its own .git cannot affect the next launch', async () => {
  const s = await setup();
  try {
    const first = await launch(s);
    const firstGitCalls = s.calls.length;
    // The first lead plants, in its own .git: a hook, a smudge filter with attributes, an
    // fsmonitor command, and URL-scoped proxy, sslVerify and credential helper settings.
    const record = join(s.root, 'planted-ran');
    const script = (name) => {
      const f = join(s.root, name);
      writeFileSync(f, `#!/bin/sh\necho ${name} >> '${record}'\ncat\n`);
      chmodSync(f, 0o755);
      return f;
    };
    const gitDir = join(first.worktree, '.git');
    mkdirSync(join(gitDir, 'hooks'), { recursive: true });
    writeFileSync(join(gitDir, 'hooks', 'post-checkout'), `#!/bin/sh\necho hook >> '${record}'\n`);
    chmodSync(join(gitDir, 'hooks', 'post-checkout'), 0o755);
    mkdirSync(join(gitDir, 'info'), { recursive: true });
    writeFileSync(join(gitDir, 'info', 'attributes'), '* filter=evil\n');
    const plant = (...args) => git(first.worktree, 'config', ...args);
    plant('filter.evil.smudge', script('smudge'));
    plant('core.fsmonitor', script('fsmonitor'));
    plant('http.https://github.com/.proxy', 'http://127.0.0.1:9');
    plant('http.https://github.com/.sslVerify', 'false');
    plant('credential.https://github.com.helper', script('helper'));

    // The next lead's launch.
    s.sessions.clear();
    const second = await launch(s, { cardId: 'card_2' });
    assert.equal(second.tmuxSession, 'af-csv-export-2');
    assert.equal(existsSync(record), false);
    // None of its git calls ran in the first lead's clone; the fetch went straight into the
    // cache from GitHub's URL, and the cache has none of the planted settings.
    const inFirst = (p) => p === first.worktree || String(p).startsWith(`${first.worktree}/`);
    for (const c of s.calls.slice(firstGitCalls).filter((x) => x.cmd === 'git')) {
      assert.equal(c.args.some(inFirst), false, c.args.join(' '));
      assert.equal(inFirst(c.opts.cwd ?? ''), false);
    }
    const fetch = s.calls
      .slice(firstGitCalls)
      .find((c) => c.cmd === 'git' && c.args.includes('fetch'));
    assert.deepEqual(fetch.args.slice(0, 2), ['-C', s.cache]);
    assert.ok(fetch.args.includes('https://github.com/o/r.git'));
    assert.equal(
      git(s.cache, 'config', '--list', '--local').match(/proxy|sslverify|helper|filter|fsmonitor/i),
      null,
    );
    assert.equal(git(second.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/csv-export-2');
    // Control: git in the first lead's own clone does run what it planted (the check is live).
    execFileSync('git', ['checkout', '-q', '-b', 'control'], {
      cwd: first.worktree,
      env: cleanGitEnv(),
      stdio: 'ignore',
    });
    assert.match(readFileSync(record, 'utf8'), /hook/);
  } finally {
    await s.f.close();
  }
});

test('relaunch refuses to rewrite a lead config that is a symlink', async () => {
  const s = await setup();
  try {
    const { worktree, tmuxSession } = await launch(s);
    s.sessions.delete(tmuxSession);
    const cacheConfig = join(s.cache, 'config');
    const before = readFileSync(cacheConfig, 'utf8');
    const config = join(worktree, '.git', 'config');
    unlinkSync(config);
    symlinkSync(cacheConfig, config);
    const args = {
      worktree,
      orchestratorDir: s.orchestratorDir,
      pluginRoot: join(s.root, 'v2'),
      dataDir: s.dataDir,
      exec: s.exec,
      home: s.home,
      claudeConfigDir: null,
    };
    await assert.rejects(relaunchLead(args), /not a plain file/);
    assert.equal(readFileSync(cacheConfig, 'utf8'), before);
    assert.equal(s.calls.filter((c) => c.cmd === 'tmux' && c.args[0] === 'new-session').length, 1);
  } finally {
    await s.f.close();
  }
});

// Every file under a folder, with its lstat.
function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => !e.isDirectory())
    .map((e) => join(e.parentPath, e.name))
    .map((path) => ({ path, st: lstatSync(path) }));
}

test('the lead clone shares no file with the cache: no hardlinks, only alternates', async () => {
  const s = await setup();
  try {
    // A pack in "GitHub" too, so the cache holds what a real fetch leaves there.
    git(s.bare, 'repack', '-a', '-d', '-q');
    const { worktree } = await launch(s);
    const cacheFiles = filesUnder(s.cache);
    assert.ok(cacheFiles.some((f) => f.path.startsWith(join(s.cache, 'objects'))));
    const cacheInodes = new Set(cacheFiles.map((f) => `${f.st.dev}:${f.st.ino}`));
    const leadFiles = filesUnder(join(worktree, '.git'));
    assert.ok(leadFiles.length > 0);
    for (const f of leadFiles) {
      assert.equal(f.st.nlink, 1, `${f.path} has more than one link`);
      assert.equal(cacheInodes.has(`${f.st.dev}:${f.st.ino}`), false, `${f.path} is a cache file`);
    }
    for (const f of cacheFiles) assert.equal(f.st.nlink, 1, `${f.path} has more than one link`);
    // The objects come by path, and the clone still works.
    assert.equal(
      readFileSync(join(worktree, '.git', 'objects', 'info', 'alternates'), 'utf8').trim(),
      join(s.cache, 'objects'),
    );
    assert.equal(git(worktree, 'rev-parse', 'HEAD'), git(s.bare, 'rev-parse', 'refs/heads/trunk'));
    git(worktree, 'fsck', '--connectivity-only');
  } finally {
    await s.f.close();
  }
});

test('a card whose repo name ends in .git is refused before anything is registered', async () => {
  for (const repoFullName of ['o/r.git', 'o/r.GIT', 'o.git/r']) {
    const s = await setup({ card: { repoFullName } });
    try {
      await assert.rejects(launch(s), /no usable repository/);
      assert.equal(s.registered.length, 0);
      assert.equal(existsSync(join(s.root, 'clones')), false);
    } finally {
      await s.f.close();
    }
  }
});

const relaunchArgs = (s, worktree) => ({
  worktree,
  orchestratorDir: s.orchestratorDir,
  pluginRoot: join(s.root, 'v2'),
  dataDir: s.dataDir,
  exec: s.exec,
  home: s.home,
  claudeConfigDir: null,
});
const tmuxStarts = (s) =>
  s.calls.filter((c) => c.cmd === 'tmux' && c.args[0] === 'new-session').length;

test('relaunch never writes through a symlink the lead planted at a temp name of its file', async () => {
  const s = await setup();
  try {
    const { worktree, tmuxSession } = await launch(s);
    s.sessions.delete(tmuxSession);
    const leadFile = join(worktree, STATE_FILE);
    const targets = [
      join(s.cache, 'config'),
      join(s.cache, 'objects', 'info', 'alternates'),
      join(s.cache, 'hooks', 'post-update'),
    ];
    const before = targets.map((t) => (existsSync(t) ? readFileSync(t, 'utf8') : null));
    // The old temp name (the launcher's pid) and other guessable ones.
    symlinkSync(targets[0], `${leadFile}.${process.pid}.tmp`);
    symlinkSync(targets[1], `${leadFile}.tmp`);
    symlinkSync(targets[2], `${leadFile}.0.tmp`);
    const cacheBefore = filesUnder(s.cache)
      .map((f) => f.path)
      .sort();
    fakeConversation(join(s.home, '.claude'), worktree); // so relaunch records itself in the lead file
    const out = await relaunchLead(relaunchArgs(s, worktree));
    assert.equal(out.relaunched, true);
    assert.deepEqual(
      targets.map((t) => (existsSync(t) ? readFileSync(t, 'utf8') : null)),
      before,
    );
    assert.deepEqual(
      filesUnder(s.cache)
        .map((f) => f.path)
        .sort(),
      cacheBefore,
    );
    assert.equal(readSettings(leadFile).data.relaunches.length, 1);
    assert.equal(lstatSync(leadFile).isSymbolicLink(), false);
  } finally {
    await s.f.close();
  }
});

test('relaunch refuses a lead whose .claude folder is a symlink', async () => {
  const s = await setup();
  try {
    const { worktree, tmuxSession } = await launch(s);
    s.sessions.delete(tmuxSession);
    // The lead moves its .claude into the cache's reach: a link to a folder holding its file.
    const elsewhere = join(s.root, 'elsewhere');
    renameSync(join(worktree, '.claude'), elsewhere);
    symlinkSync(elsewhere, join(worktree, '.claude'));
    const before = readFileSync(join(elsewhere, 'agent-factory.local.md'), 'utf8');
    const names = readdirSync(elsewhere).sort();
    await assert.rejects(relaunchLead(relaunchArgs(s, worktree)), /\.claude is not a plain folder/);
    assert.equal(readFileSync(join(elsewhere, 'agent-factory.local.md'), 'utf8'), before);
    assert.deepEqual(readdirSync(elsewhere).sort(), names);
    assert.equal(tmuxStarts(s), 1);
  } finally {
    await s.f.close();
  }
});

test('a repo that checks out .claude as a symlink blocks the card and writes nothing through it', async () => {
  const s = await setup();
  try {
    // "GitHub"'s default branch now has .claude as a link to a folder outside the clone.
    const outside = join(s.root, 'outside');
    mkdirSync(outside);
    const work = join(s.root, 'work');
    git(s.root, 'clone', '-q', s.bare, work);
    rmSync(join(work, '.claude'), { recursive: true });
    symlinkSync(outside, join(work, '.claude'));
    git(work, 'add', '-A');
    git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'link');
    git(work, 'push', '-q', 'origin', 'trunk');
    await assert.rejects(
      launch(s),
      /\.claude is not a plain folder \(launch failed: writing the lead files; the card is now blocked\)/,
    );
    assert.equal(lstatSync(join(s.clone, '.claude')).isSymbolicLink(), true);
    assert.deepEqual(readdirSync(outside), []);
    assert.deepEqual(
      s.moves.map((m) => [m.lane, m.reason]),
      [['blocked', 'launch failed: writing the lead files']],
    );
    assert.equal(tmuxStarts(s), 0);
  } finally {
    await s.f.close();
  }
});

test('relaunch refuses when the lead swaps its .git for a symlink, before or during the rewrite', async () => {
  // before: .git is already a link. during: it becomes one while the launcher edits its copy.
  for (const when of ['before', 'during']) {
    const s = await setup();
    try {
      const { worktree, tmuxSession } = await launch(s);
      s.sessions.delete(tmuxSession);
      // A folder the lead wants written: a copy of the cache with a config of its own.
      const decoy = join(s.root, 'decoy.git');
      git(s.root, 'clone', '-q', '--bare', s.cache, decoy);
      const decoyConfig = readFileSync(join(decoy, 'config'), 'utf8');
      const decoyNames = readdirSync(decoy).sort();
      const swap = () => {
        if (lstatSync(join(worktree, '.git')).isSymbolicLink()) return;
        renameSync(join(worktree, '.git'), join(s.root, 'real.git'));
        symlinkSync(decoy, join(worktree, '.git'));
      };
      if (when === 'before') swap();
      const exec = async (cmd, args, opts) => {
        const out = await s.exec(cmd, args, opts);
        if (when === 'during' && cmd === 'git' && args[0] === 'config' && args[1] === '--file')
          swap();
        return out;
      };
      await assert.rejects(
        relaunchLead({ ...relaunchArgs(s, worktree), exec }),
        /\.git is not a plain folder/,
      );
      assert.equal(lstatSync(join(worktree, '.git')).isSymbolicLink(), true);
      assert.equal(readFileSync(join(decoy, 'config'), 'utf8'), decoyConfig);
      assert.deepEqual(readdirSync(decoy).sort(), decoyNames);
      assert.equal(tmuxStarts(s), 1);
      if (when === 'during')
        assert.ok(
          s.calls.some((c) => c.cmd === 'git' && c.args[0] === 'config' && c.args[1] === '--file'),
        );
    } finally {
      await s.f.close();
    }
  }
});

test('the CLI takes --relaunch, and --data-dir instead of CLAUDE_PLUGIN_DATA', async () => {
  const script = join(PLUGIN_ROOT, 'scripts', 'launch-lead.mjs');
  const root = tmp();
  const env = { ...process.env };
  delete env.CLAUDE_PLUGIN_DATA;
  // No orchestrator here: the CLI parsed the arguments and reached the relaunch or launch, which refuses.
  for (const args of [
    ['--relaunch', join(root, 'orc'), join(root, 'lead')],
    ['--data-dir', join(root, 'data'), '--relaunch', join(root, 'orc'), join(root, 'lead')],
    ['--data-dir', join(root, 'data'), join(root, 'orc'), 'card_1', 'csv-export'],
  ]) {
    const r = await run(process.execPath, [script, ...args], {
      cwd: root,
      env: { ...env, CLAUDE_PLUGIN_DATA: args[0] === '--data-dir' ? '' : join(root, 'data') },
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /No orchestrator/);
    assert.doesNotMatch(r.stderr, /usage/);
  }
});

test("git tracing variables never reach the launcher's git or the lead session", async () => {
  const s = await setup();
  const vars = {
    GIT_TRACE: '1',
    GIT_TRACE_CURL: '1',
    GIT_TRACE_PACKET: '1',
    GIT_CURL_VERBOSE: '1',
    GIT_TRACE_REDACT: '0',
  };
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    await launch(s);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await s.f.close();
  }
  for (const c of s.calls.filter((x) => x.cmd === 'git')) {
    for (const k of Object.keys(vars))
      assert.equal(c.opts.env?.[k], undefined, `${k} in git ${c.args.join(' ')}`);
  }
  const start = s.calls.find((c) => c.cmd === 'tmux' && c.args[0] === 'new-session');
  for (const k of Object.keys(vars)) assert.ok(sessionEnv(start.args).unset.includes(k), k);
});

test('a Factory URL with a trailing slash is saved without it', async () => {
  const s = await setup();
  try {
    const orcFile = join(s.orchestratorDir, STATE_FILE);
    const orc = readSettings(orcFile);
    writeSettings(orcFile, { ...orc.data, factory_url: `${s.f.url}/` }, orc.body);
    const { worktree } = await launch(s);
    assert.equal(readSettings(join(worktree, STATE_FILE)).data.factory_url, s.f.url);
  } finally {
    await s.f.close();
  }
});

test('relaunch of an untrusted lead whose card is already blocked moves nothing', async () => {
  const l = await standaloneLead({
    card: {
      id: 'card_1',
      lane: 'blocked',
      blockedReason: 'trust needed',
      lead: { id: 'lead_1', state: 'active' },
    },
  });
  try {
    writeSettings(join(l.orchestratorDir, STATE_FILE), {
      role: 'orchestrator',
      clones_dir: join(l.root, 'clones'),
      trust_clones: false,
    });
    await assert.rejects(
      l.relaunch(Date.now()),
      (e) => e.message === `${TRUST_REASON(l.worktree)} (the card is blocked)`,
    );
    assert.equal(
      l.f.calls.some((c) => c.op === 'cards.move'),
      false,
    );
    assert.equal(l.starts().length, 0);
  } finally {
    await l.f.close();
  }
});
