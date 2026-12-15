import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { credentialHelperCommand } from '../scripts/launch-lead.mjs';
import { STATE_FILE } from '../scripts/lib/agent.mjs';
import { FactoryError } from '../scripts/lib/rpc.mjs';
import { writeSettings } from '../scripts/lib/settings.mjs';
import { leadToken } from '../scripts/lib/token.mjs';
import { startFakeFactory } from './fake-factory.mjs';
import { localhostCert, startRecordingProxy } from './recording-proxy.mjs';
import { tempDir } from './tmp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const HELPER = join(here, '..', 'scripts', 'git-credential-factory');
const GH = join(here, '..', 'scripts', 'gh-factory');
const tmp = () => realpathSync(tempDir('af-token-'));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

// A repo with one commit, a linked worktree holding a lead state file, and a data dir.
function setup(factoryUrl) {
  const root = tmp();
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(
    repo,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'init',
  );
  const worktree = join(root, 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/x', worktree);
  writeSettings(join(worktree, STATE_FILE), { role: 'lead', lead_id: 'lead_1', key: 'fak_k' });
  const dataDir = join(root, 'data');
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({ factoryUrl, token: 'pat' }));
  return { root, repo, worktree, dataDir };
}

const iso = (ms) => new Date(ms).toISOString();
const tokenHandler = (state) => (input) => {
  state.n = (state.n ?? 0) + 1;
  state.input = input;
  return { token: `ghs_${state.n}`, expiresAt: iso(state.expires), repoFullName: 'o/r' };
};

test('mints and caches a token at the per-worktree git dir with 0600', async () => {
  const state = { expires: Date.now() + 3600_000 };
  const f = await startFakeFactory({ 'github.token': tokenHandler(state) });
  try {
    const { worktree, dataDir } = setup(f.url);
    const t = await leadToken({ worktree, dataDir });
    assert.equal(t.token, 'ghs_1');
    assert.equal(t.repoFullName, 'o/r');
    assert.deepEqual(state.input, { lead: { leadId: 'lead_1', key: 'fak_k' } });
    const gitDir = git(worktree, 'rev-parse', '--absolute-git-dir');
    assert.match(gitDir, /\.git\/worktrees\/wt$/);
    const cache = join(gitDir, 'agent-factory-token');
    assert.equal(statSync(cache).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(cache, 'utf8')).token, 'ghs_1');
  } finally {
    await f.close();
  }
});

test('reuses a cached token with more than 10 minutes left; refreshes otherwise', async () => {
  const state = { expires: Date.now() + 3600_000 };
  const f = await startFakeFactory({ 'github.token': tokenHandler(state) });
  try {
    const { worktree, dataDir } = setup(f.url);
    const now = Date.now();
    assert.equal((await leadToken({ worktree, dataDir, now })).token, 'ghs_1');
    assert.equal((await leadToken({ worktree, dataDir, now: now + 60_000 })).token, 'ghs_1');
    assert.equal(state.n, 1);
    // Fewer than 10 minutes left: refresh.
    state.expires = now + 7200_000;
    assert.equal(
      (await leadToken({ worktree, dataDir, now: now + 3600_000 - 5 * 60_000 })).token,
      'ghs_2',
    );
    assert.equal(state.n, 2);
  } finally {
    await f.close();
  }
});

test('leadToken throws the FactoryError on not_found', async () => {
  const f = await startFakeFactory({
    'github.token': () => ({ error: { code: 'not_found', message: 'parked' } }),
  });
  try {
    const { worktree, dataDir } = setup(f.url);
    await assert.rejects(
      leadToken({ worktree, dataDir }),
      (e) => e instanceof FactoryError && e.code === 'not_found',
    );
  } finally {
    await f.close();
  }
});

// Async on purpose: the fake Factory lives in this process, so a blocking spawn would deadlock.
const run = (args, opts) => runCmd(process.execPath, args, opts);
const runCmd = (cmd, args, { cwd, input = '', env = process.env }) =>
  new Promise((resolve) => {
    const c = spawn(cmd, args, { cwd, env });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => (stdout += d));
    c.stderr.on('data', (d) => (stderr += d));
    c.on('close', (status) => resolve({ status, stdout, stderr }));
    c.stdin.end(input);
  });
const runHelper = (cwd, dataDir, action, input) => run([HELPER, dataDir, action], { cwd, input });

test('the credential helper answers get for github.com only', async () => {
  const state = { expires: Date.now() + 3600_000 };
  const f = await startFakeFactory({ 'github.token': tokenHandler(state) });
  try {
    const { worktree, dataDir } = setup(f.url);
    const sub = join(worktree, 'sub');
    mkdirSync(sub);
    const ok = await runHelper(sub, dataDir, 'get', 'protocol=https\nhost=github.com\n\n');
    assert.equal(ok.status, 0);
    assert.equal(ok.stdout, 'username=x-access-token\npassword=ghs_1\n');
    assert.equal(ok.stderr, '');
    const other = await runHelper(worktree, dataDir, 'get', 'protocol=https\nhost=example.com\n\n');
    assert.equal(other.status, 0);
    assert.equal(other.stdout, '');
    for (const action of ['store', 'erase']) {
      const r = await runHelper(worktree, dataDir, action, 'protocol=https\nhost=github.com\n\n');
      assert.equal(r.status, 0);
      assert.equal(r.stdout, '');
    }
    assert.equal(state.n, 1);
  } finally {
    await f.close();
  }
});

test('the credential helper prints nothing on not_found', async () => {
  const f = await startFakeFactory({
    'github.token': () => ({ error: { code: 'not_found', message: 'parked' } }),
  });
  try {
    const { worktree, dataDir } = setup(f.url);
    const r = await runHelper(worktree, dataDir, 'get', 'protocol=https\nhost=github.com\n\n');
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, '');
  } finally {
    await f.close();
  }
});

const REFUSAL =
  'o/r is not protected: no ruleset on main. Add a ruleset on its default branch that requires at least one approving review, dismisses stale approvals (or requires approval of the last push), and that the Factory App cannot bypass.';

test("the credential helper prints Factory's message when the token is forbidden, and still exits 0", async () => {
  const f = await startFakeFactory({
    'github.token': () => ({ error: { code: 'forbidden', message: REFUSAL } }),
  });
  try {
    const { worktree, dataDir } = setup(f.url);
    const r = await runHelper(worktree, dataDir, 'get', 'protocol=https\nhost=github.com\n\n');
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr.trim(), `git-credential-factory: ${REFUSAL}`);
  } finally {
    await f.close();
  }
});

test("gh-factory prints Factory's message for a forbidden token and exits non-zero; other codes keep the code-only text", async () => {
  for (const [code, expected] of [
    ['forbidden', `gh-factory: ${REFUSAL}`],
    ['unavailable', 'gh-factory: cannot get a GitHub token (unavailable)'],
  ]) {
    const f = await startFakeFactory({
      'github.token': () => ({ error: { code, message: REFUSAL } }),
    });
    try {
      const { worktree, dataDir } = setup(f.url);
      const r = await run([GH, dataDir, '--', 'pr', 'list'], { cwd: worktree });
      assert.equal(r.status, 1);
      assert.equal(r.stderr.trim(), expected);
    } finally {
      await f.close();
    }
  }
});

test('gh-factory passes GH_TOKEN in the environment, not argv', async () => {
  const state = { expires: Date.now() + 3600_000 };
  const f = await startFakeFactory({ 'github.token': tokenHandler(state) });
  try {
    const { root, worktree, dataDir } = setup(f.url);
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const fake = join(bin, 'gh');
    writeFileSync(
      fake,
      '#!/bin/sh\necho "TOKEN=$GH_TOKEN"\nfor a in "$@"; do echo "ARG:$a"; done\nexit 3\n',
    );
    chmodSync(fake, 0o755);
    const r = await run([GH, dataDir, '--', 'pr', 'list', 'a b', '--', '--title=x y'], {
      cwd: worktree,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    assert.equal(r.status, 3);
    assert.match(r.stdout, /^TOKEN=ghs_1$/m);
    assert.deepEqual(
      r.stdout.split('\n').filter((l) => l.startsWith('ARG:')),
      ['ARG:pr', 'ARG:list', 'ARG:a b', 'ARG:--', 'ARG:--title=x y'],
    );
    assert.doesNotMatch(r.stdout, /ARG:.*ghs_/);
  } finally {
    await f.close();
  }
});

test('the credential helper refuses http and look-alike hosts', async () => {
  const state = { expires: Date.now() + 3600_000 };
  const f = await startFakeFactory({ 'github.token': tokenHandler(state) });
  try {
    const { worktree, dataDir } = setup(f.url);
    for (const input of [
      'protocol=http\nhost=github.com\n\n',
      'protocol=https\nhost=github.com.evil.com\n\n',
      'host=github.com\n\n',
    ]) {
      const r = await runHelper(worktree, dataDir, 'get', input);
      assert.equal(r.status, 0);
      assert.equal(r.stdout, '');
    }
    assert.equal(state.n, undefined);
  } finally {
    await f.close();
  }
});

test('the credential helper prints nothing in a repo with no lead file', async () => {
  const f = await startFakeFactory({
    'github.token': tokenHandler({ expires: Date.now() + 3600_000 }),
  });
  try {
    const { repo, dataDir } = setup(f.url);
    const r = await runHelper(repo, dataDir, 'get', 'protocol=https\nhost=github.com\n\n');
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, '');
  } finally {
    await f.close();
  }
});

test('a corrupt cache file is replaced by a fresh token', async () => {
  const state = { expires: Date.now() + 3600_000 };
  const f = await startFakeFactory({ 'github.token': tokenHandler(state) });
  try {
    const { worktree, dataDir } = setup(f.url);
    const cache = join(git(worktree, 'rev-parse', '--absolute-git-dir'), 'agent-factory-token');
    writeFileSync(cache, '{not json');
    assert.equal((await leadToken({ worktree, dataDir })).token, 'ghs_1');
    assert.equal(JSON.parse(readFileSync(cache, 'utf8')).token, 'ghs_1');
  } finally {
    await f.close();
  }
});

// The environment of a sandboxed lead command: only the sandbox's proxy leads out, and, as in
// Claude Code's sandbox, NO_PROXY lists localhost, where this test's Factory runs.
const SANDBOX_NO_PROXY = 'localhost,127.0.0.1,::1';
function behindProxy(proxyUrl, certFile) {
  const env = { ...process.env };
  for (const k of Object.keys(env))
    if (/^(https?|all|no)_proxy$/i.test(k) || k === 'NODE_USE_ENV_PROXY') delete env[k];
  return {
    ...env,
    HTTPS_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
    NO_PROXY: SANDBOX_NO_PROXY,
    no_proxy: SANDBOX_NO_PROXY,
    NODE_EXTRA_CA_CERTS: certFile,
  };
}

test('the credential helper and gh-factory reach Factory through the sandbox proxy (HTTPS_PROXY), whatever NO_PROXY says', async (t) => {
  const work = tmp();
  const tls = localhostCert(work);
  if (!tls) return t.skip('openssl is not installed');
  const state = { expires: Date.now() + 3600_000 };
  const f = await startFakeFactory({ 'github.token': tokenHandler(state) }, { tls });
  const proxy = await startRecordingProxy();
  try {
    const { root, worktree, dataDir } = setup(f.url);
    const target = new URL(f.url).host;
    assert.match(target, /^localhost:\d+$/);
    const env = behindProxy(proxy.url, tls.certFile);
    const cache = join(git(worktree, 'rev-parse', '--absolute-git-dir'), 'agent-factory-token');
    const credentialInput = 'protocol=https\nhost=github.com\n\n';

    // The helper exactly as the launcher configures it in a lead's clone; git runs a `!` helper
    // through the shell, with the action appended.
    const helper = credentialHelperCommand(join(here, '..'), dataDir);
    assert.ok(helper.startsWith('!'));
    const viaGit = await runCmd('sh', ['-c', `${helper.slice(1)} get`], {
      cwd: worktree,
      env,
      input: credentialInput,
    });
    assert.equal(viaGit.stdout, 'username=x-access-token\npassword=ghs_1\n');
    assert.deepEqual(proxy.connects, [target]);

    // The helper started by its own shebang.
    rmSync(cache);
    const viaShebang = await runCmd(HELPER, [dataDir, 'get'], {
      cwd: worktree,
      env,
      input: credentialInput,
    });
    assert.equal(viaShebang.stdout, 'username=x-access-token\npassword=ghs_2\n');
    assert.deepEqual(proxy.connects, [target, target]);
    proxy.connects.length = 1;
    state.n = 1;

    // gh-factory, started by its own shebang as a lead runs it. gh itself keeps the NO_PROXY it
    // was given: only the helper's own Factory request ignores it.
    rmSync(cache);
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'gh'),
      '#!/bin/sh\necho "TOKEN=$GH_TOKEN"\necho "NO_PROXY=${NO_PROXY-unset} no_proxy=${no_proxy-unset}"\nenv | grep "^AF_" || true\n',
      { mode: 0o755 },
    );
    const gh = await runCmd(GH, [dataDir, '--', 'repo', 'view'], {
      cwd: worktree,
      env: { ...env, PATH: `${bin}:${env.PATH}` },
    });
    assert.equal(gh.status, 0, gh.stderr);
    assert.match(gh.stdout, /^TOKEN=ghs_2$/m);
    assert.match(
      gh.stdout,
      new RegExp(`^NO_PROXY=${SANDBOX_NO_PROXY} no_proxy=${SANDBOX_NO_PROXY}$`, 'm'),
    );
    assert.doesNotMatch(gh.stdout, /^AF_/m);
    assert.deepEqual(proxy.connects, [target, target]);

    // The check is live: node with the proxy option but the sandbox's NO_PROXY goes around the proxy.
    rmSync(cache);
    const direct = await runCmd(process.execPath, ['--use-env-proxy', HELPER, dataDir, 'get'], {
      cwd: worktree,
      env,
      input: credentialInput,
    });
    assert.equal(direct.stdout, 'username=x-access-token\npassword=ghs_3\n');
    assert.equal(proxy.connects.length, 2);
  } finally {
    await proxy.close();
    await f.close();
  }
});

test('gh-factory ignores AF_NO_PROXY values left unexpanded (macOS splits shebang words itself)', async () => {
  const state = { expires: Date.now() + 3600_000 };
  const f = await startFakeFactory({ 'github.token': tokenHandler(state) });
  try {
    const { root, worktree, dataDir } = setup(f.url);
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(k)) delete env[k];
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'gh'),
      '#!/bin/sh\necho "NO_PROXY=${NO_PROXY-unset} no_proxy=${no_proxy-unset}"\nenv | grep "^AF_" || true\n',
      { mode: 0o755 },
    );
    // Started by node, not the shebang: the AF_ values are what macOS's env leaves, unexpanded.
    const r = await run([GH, dataDir, '--', 'repo', 'view'], {
      cwd: worktree,
      env: {
        ...env,
        AF_NO_PROXY: '${NO_PROXY}',
        AF_no_proxy: '${no_proxy}',
        PATH: `${bin}:${env.PATH}`,
      },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'NO_PROXY=unset no_proxy=unset\n');
  } finally {
    await f.close();
  }
});

test('outside a sandbox (no proxy set), gh-factory hands gh the environment it was given', async () => {
  const state = { expires: Date.now() + 3600_000 };
  const f = await startFakeFactory({ 'github.token': tokenHandler(state) });
  try {
    const { root, worktree, dataDir } = setup(f.url);
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(k)) delete env[k];
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'gh'),
      '#!/bin/sh\necho "NO_PROXY=${NO_PROXY-unset} no_proxy=${no_proxy-unset}"\nenv | grep "^AF_" || true\n',
      { mode: 0o755 },
    );
    const r = await runCmd(GH, [dataDir, '--', 'repo', 'view'], {
      cwd: worktree,
      env: { ...env, PATH: `${bin}:${env.PATH}` },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'NO_PROXY=unset no_proxy=unset\n');
    assert.equal(state.n, 1);
  } finally {
    await f.close();
  }
});
