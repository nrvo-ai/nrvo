import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  appJwt,
  buildManifest,
  compareApp,
  EVENTS,
  envLines,
  exchange,
  mergeEnvFile,
  PERMISSIONS,
  runServer,
} from '../scripts/lib/app-manifest.mjs';

const SCRIPT = new URL('../scripts/create-github-app.mjs', import.meta.url).pathname;

const SECRETS = {
  pem: '-----BEGIN RSA PRIVATE KEY-----\nSECRETKEYBODY\n-----END RSA PRIVATE KEY-----\n',
  webhook_secret: 'whsec-SECRET-1',
  client_secret: 'clsec-SECRET-2',
};
const CODE = 'code_SECRET-3';
const APP = {
  id: 4242,
  slug: 'factory-dev-test',
  html_url: 'https://github.com/apps/factory-dev-test',
  client_id: 'Iv1.abc',
  owner: { login: 'someone' },
  ...SECRETS,
};

// A temp folder removed when the test ends.
function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'af-app-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A fake GitHub API answering the manifest conversion. Records every request.
async function fakeGitHub(t, { status = 201, body = APP } = {}) {
  const seen = [];
  const server = createServer((req, res) => {
    let data = '';
    req.on('data', (d) => (data += d));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: data });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

// Runs the CLI. onStderr(text, child) is called as stderr grows.
function runCli(args, { env = {}, input, onStderr } = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [SCRIPT, ...args], {
      env: { PATH: process.env.PATH, ...env },
    });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => (stdout += d));
    c.stderr.on('data', (d) => {
      stderr += d;
      onStderr?.(stderr, c);
    });
    c.on('close', (status) => resolve({ status, stdout, stderr }));
    if (input !== undefined) c.stdin.end(input);
  });
}

function assertNoSecret(text) {
  for (const s of [...Object.values(SECRETS), 'SECRETKEYBODY', CODE])
    assert.ok(!text.includes(s), `leaked ${s}`);
}

test('the manifest matches the spec exactly', () => {
  const m = buildManifest({
    name: 'factory-dev-x',
    webhookUrl: 'https://smee.io/abc',
    publicUrl: 'http://localhost:5184',
    redirectUrl: 'http://127.0.0.1:8799/callback',
  });
  assert.deepEqual(m, {
    name: 'factory-dev-x',
    url: 'http://localhost:5184',
    hook_attributes: { url: 'https://smee.io/abc', active: true },
    redirect_url: 'http://127.0.0.1:8799/callback',
    callback_urls: ['http://localhost:5184/github/setup'],
    setup_url: 'http://localhost:5184/github/setup',
    request_oauth_on_install: true,
    public: false,
    default_permissions: {
      contents: 'write',
      pull_requests: 'write',
      issues: 'write',
      checks: 'read',
      metadata: 'read',
      members: 'read',
    },
    default_events: [
      'issues',
      'issue_comment',
      'pull_request',
      'pull_request_review',
      'pull_request_review_comment',
      'check_suite',
      'push',
    ],
  });
});

test('envLines writes the six GitHub variables, and mergeEnvFile replaces only those six', () => {
  const lines = envLines(APP, '/k/factory-dev-test.pem');
  assert.equal(
    lines,
    [
      'GITHUB_APP_ID=4242',
      'GITHUB_APP_SLUG=factory-dev-test',
      'GITHUB_APP_PRIVATE_KEY_PATH=/k/factory-dev-test.pem',
      'GITHUB_WEBHOOK_SECRET=whsec-SECRET-1',
      'GITHUB_APP_CLIENT_ID=Iv1.abc',
      'GITHUB_APP_CLIENT_SECRET=clsec-SECRET-2',
      '',
    ].join('\n'),
  );
  const merged = mergeEnvFile(
    '# dev\nDEV_LOGIN=1\nGITHUB_APP_ID=1\nexport GITHUB_WEBHOOK_SECRET=old\nGITHUB_API_URL=https://ghe.example/api/v3\nGITHUB_APP_SLUGX=keep\nFACTORY_PUBLIC_URL=http://x\n',
    lines,
  );
  assert.equal(
    merged,
    `# dev\nDEV_LOGIN=1\nGITHUB_API_URL=https://ghe.example/api/v3\nGITHUB_APP_SLUGX=keep\nFACTORY_PUBLIC_URL=http://x\n${lines}`,
  );
  assert.equal(mergeEnvFile('', lines), lines);
  assert.equal(mergeEnvFile('A=1', lines), `A=1\n${lines}`);
  // A path with spaces is quoted.
  assert.match(envLines(APP, '/a b/k.pem'), /^GITHUB_APP_PRIVATE_KEY_PATH="\/a b\/k.pem"$/m);
});

test('the page posts the manifest to /settings/apps/new?state=, or the org form with an owner', async () => {
  const manifest = buildManifest({
    name: 'n',
    webhookUrl: 'https://smee.io/a',
    publicUrl: 'http://localhost:5184',
  });
  for (const [owner, action] of [
    [undefined, 'https://github.com/settings/apps/new?state=st4te'],
    ['my-org', 'https://github.com/organizations/my-org/settings/apps/new?state=st4te'],
  ]) {
    const s = await runServer({ port: 0, state: 'st4te', manifest, owner, timeoutMs: 5000 });
    try {
      assert.match(s.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
      const html = await (await fetch(s.url)).text();
      assert.ok(html.includes(`action="${action}"`), html);
      assert.match(html, /method="post"/);
      const value = /name="manifest" value="([^"]*)"/.exec(html)[1];
      const decoded = value
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
      assert.deepEqual(JSON.parse(decoded), manifest);
    } finally {
      s.close();
      await s.done.catch(() => {});
    }
  }
});

test('the server refuses a wrong state and a foreign Host, and resolves the right code', async () => {
  const manifest = buildManifest({
    name: 'n',
    webhookUrl: 'https://smee.io/a',
    publicUrl: 'http://localhost:5184',
  });
  const s = await runServer({ port: 0, state: 'good', manifest, timeoutMs: 5000 });
  try {
    const bad = await fetch(`${s.url}callback?code=abc&state=bad`);
    assert.equal(bad.status, 400);
    const port = new URL(s.url).port;
    const foreign = await new Promise((resolve) => {
      import('node:http').then(({ request }) => {
        const req = request(
          {
            host: '127.0.0.1',
            port,
            path: '/callback?code=abc&state=good',
            headers: { host: `evil.example:${port}` },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.end();
      });
    });
    assert.equal(foreign, 421);
    const ok = await fetch(`${s.url}callback?code=abc&state=good`);
    assert.equal(ok.status, 200);
    assert.equal(await s.done, 'abc');
  } finally {
    s.close();
  }
});

test('the server times out', async () => {
  const manifest = buildManifest({
    name: 'n',
    webhookUrl: 'https://smee.io/a',
    publicUrl: 'http://localhost:5184',
  });
  const s = await runServer({ port: 0, state: 'x', manifest, timeoutMs: 50 });
  await assert.rejects(s.done, /timed out/);
});

test('exchange refuses a bad code before calling GitHub', async () => {
  let called = 0;
  const fetchImpl = async () => {
    called++;
    throw new Error('should not be called');
  };
  for (const code of ['', 'a/b', '../x', 'a b', 'a?b']) {
    await assert.rejects(exchange(code, { fetchImpl }), /bad code/);
  }
  assert.equal(called, 0);
});

test('exchange posts the code to the conversions endpoint and checks the reply', async (t) => {
  const gh = await fakeGitHub(t);
  const app = await exchange(CODE, { apiUrl: gh.url });
  assert.equal(app.slug, 'factory-dev-test');
  assert.equal(gh.seen.length, 1);
  assert.equal(gh.seen[0].method, 'POST');
  assert.equal(gh.seen[0].url, `/app-manifests/${CODE}/conversions`);
  assert.equal(gh.seen[0].headers.authorization, undefined);

  const badSlug = await fakeGitHub(t, { body: { ...APP, slug: '../../evil' } });
  await assert.rejects(exchange(CODE, { apiUrl: badSlug.url }), /unexpected reply/);
  const refused = await fakeGitHub(t, { status: 404, body: { message: 'Not Found' } });
  await assert.rejects(
    exchange(CODE, { apiUrl: refused.url }),
    (e) => /HTTP 404/.test(e.message) && !e.message.includes(CODE),
  );
});

// Starts the CLI's server, clicks through like a browser would (page, then the callback with the
// page's state), and returns the CLI's result.
async function createThroughServer(t, home, gh, extra = []) {
  const env = join(home, 'factory', '.env.factory');
  let clicked = false;
  const r = await runCli(
    [
      '--name',
      'factory-dev-test',
      '--webhook-url',
      'https://smee.io/abc',
      '--env',
      env,
      '--port',
      '0',
      '--api-url',
      gh.url,
      ...extra,
    ],
    {
      env: { HOME: home },
      onStderr: async (text) => {
        const m = /(http:\/\/127\.0\.0\.1:\d+\/)/.exec(text);
        if (!m || clicked) return;
        clicked = true;
        const html = await (await fetch(m[1])).text();
        const state = /\?state=([0-9a-f]+)"/.exec(html)[1];
        await fetch(`${m[1]}callback?code=${CODE}&state=${state}`);
      },
    },
  );
  return { r, env };
}

test('the CLI exchanges the code, writes the key and env at 0600, merges the env file and prints only id, slug and html_url', async (t) => {
  const home = tempDir(t);
  const gh = await fakeGitHub(t);
  const env = join(home, 'factory', '.env.factory');
  mkdirSync(join(home, 'factory'));
  writeFileSync(env, 'DEV_LOGIN=1\nGITHUB_APP_ID=1\n', { mode: 0o644 });
  const { r } = await createThroughServer(t, home, gh);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    id: 4242,
    slug: 'factory-dev-test',
    html_url: 'https://github.com/apps/factory-dev-test',
  });
  assertNoSecret(r.stdout);
  assertNoSecret(r.stderr);
  const key = join(home, '.factory', 'factory-dev-test.pem');
  assert.equal(readFileSync(key, 'utf8'), SECRETS.pem);
  assert.equal(statSync(key).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, '.factory')).mode & 0o777, 0o700);
  assert.equal(statSync(env).mode & 0o777, 0o600);
  assert.equal(readFileSync(env, 'utf8'), `DEV_LOGIN=1\n${envLines(APP, key)}`);
  assert.equal(gh.seen.length, 1);
});

test('the CLI takes --key-file and --owner', async (t) => {
  const home = tempDir(t);
  const gh = await fakeGitHub(t);
  const key = join(home, 'keys', 'mine.pem');
  const { r, env } = await createThroughServer(t, home, gh, [
    '--key-file',
    key,
    '--owner',
    'my-org',
  ]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(statSync(key).mode & 0o777, 0o600);
  assert.match(readFileSync(env, 'utf8'), new RegExp(`^GITHUB_APP_PRIVATE_KEY_PATH=${key}$`, 'm'));
  assert.equal(existsSync(join(home, '.factory')), false);
});

test('a callback with a wrong state is refused, and the timeout writes nothing and exits 1', async (t) => {
  const home = tempDir(t);
  const gh = await fakeGitHub(t);
  const env = join(home, '.env.factory');
  let status;
  const r = await runCli(
    [
      '--name',
      'n',
      '--webhook-url',
      'https://smee.io/abc',
      '--env',
      env,
      '--port',
      '0',
      '--api-url',
      gh.url,
      '--timeout-ms',
      '1500',
    ],
    {
      env: { HOME: home },
      onStderr: async (text) => {
        const m = /(http:\/\/127\.0\.0\.1:\d+\/)/.exec(text);
        if (!m || status !== undefined) return;
        status = 0;
        status = (await fetch(`${m[1]}callback?code=${CODE}&state=wrong`)).status;
      },
    },
  );
  assert.equal(status, 400);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /timed out/);
  assert.equal(r.stdout, '');
  assert.equal(gh.seen.length, 0);
  assert.deepEqual(readdirSync(home), []);
});

test('--code finishes the exchange from stdin without the server, from a code or a pasted callback URL', async (t) => {
  for (const input of [`${CODE}\n`, `http://127.0.0.1:8799/callback?code=${CODE}&state=abc\n`]) {
    const home = tempDir(t);
    const gh = await fakeGitHub(t);
    const env = join(home, '.env.factory');
    const r = await runCli(['--code', '--env', env, '--api-url', gh.url], {
      env: { HOME: home },
      input,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).slug, 'factory-dev-test');
    assertNoSecret(r.stdout + r.stderr);
    assert.equal(gh.seen[0].url, `/app-manifests/${CODE}/conversions`);
    assert.equal(statSync(env).mode & 0o777, 0o600);
  }
});

test('--code refuses a bad code before calling GitHub, and refuses a code on argv', async (t) => {
  const home = tempDir(t);
  const gh = await fakeGitHub(t);
  const env = join(home, '.env.factory');
  const bad = await runCli(['--code', '--env', env, '--api-url', gh.url], {
    env: { HOME: home },
    input: 'a/../b\n',
  });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /bad code/);
  const argv = await runCli(['--code', CODE, '--env', env, '--api-url', gh.url], {
    env: { HOME: home },
    input: '',
  });
  assert.equal(argv.status, 2);
  assertNoSecret(argv.stderr);
  assert.equal(gh.seen.length, 0);
  assert.deepEqual(readdirSync(home), []);
});

test('--api-url takes only https or a loopback http URL, and a refused one sends nothing', async (t) => {
  const home = tempDir(t);
  const gh = await fakeGitHub(t);
  const env = join(home, '.env.factory');
  for (const url of [
    'http://example.com',
    'http://10.0.0.1:8080',
    'ftp://127.0.0.1',
    'file:///etc',
    'not a url',
  ]) {
    const r = await runCli(['--code', '--env', env, '--api-url', url], {
      env: { HOME: home },
      input: `${CODE}\n`,
    });
    assert.equal(r.status, 2, url);
    assert.match(r.stderr, /--api-url/);
    assertNoSecret(r.stderr);
  }
  for (const url of ['https://api.github.com', 'http://localhost:1', 'http://127.0.0.1:1']) {
    const r = await runCli(['--verify', '--env', env, '--api-url', url], {
      env: { HOME: home },
      input: '',
    });
    assert.equal(r.status, 1, url); // accepted; fails later on the missing env file
    assert.match(r.stderr, /no env file/);
  }
  assert.equal(gh.seen.length, 0);
  assert.deepEqual(readdirSync(home), []);
});

test('the CLI refuses missing arguments with exit 2', async () => {
  const r = await runCli(['--name', 'n'], { input: '' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--webhook-url/);
});

// Task 2: --verify.

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

// Checks an App JWT against the test key; returns its payload, or null.
function checkJwt(jwt) {
  const [h, p, sig] = String(jwt).split('.');
  const head = JSON.parse(Buffer.from(h, 'base64url'));
  if (head.alg !== 'RS256') return null;
  const ok = createVerify('RSA-SHA256')
    .update(`${h}.${p}`)
    .verify(publicKey, Buffer.from(sig, 'base64url'));
  return ok ? JSON.parse(Buffer.from(p, 'base64url')) : null;
}

// A fake GitHub answering GET /app for a JWT signed by the test key with iss 4242.
async function fakeAppApi(t, app) {
  const seen = [];
  const server = createServer((req, res) => {
    const jwt = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    const payload = checkJwt(jwt);
    seen.push({ url: req.url, payload });
    const good = req.method === 'GET' && req.url === '/app' && payload?.iss === '4242';
    res.writeHead(good ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(good ? app : { message: 'A JSON web token could not be decoded' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

const FULL_APP = {
  id: 4242,
  slug: 'factory-dev-test',
  permissions: { ...PERMISSIONS },
  events: [...EVENTS],
};

function verifyEnv(t) {
  const home = tempDir(t);
  const key = join(home, 'k.pem');
  writeFileSync(key, privateKey, { mode: 0o600 });
  const env = join(home, '.env.factory');
  writeFileSync(
    env,
    `DEV_LOGIN=1\nGITHUB_APP_ID=4242\nGITHUB_APP_PRIVATE_KEY_PATH=${key}\nGITHUB_APP_CLIENT_SECRET=clsec-SECRET-2\n`,
    { mode: 0o600 },
  );
  return env;
}

test('appJwt is RS256 with the App id as iss and a short life', () => {
  const now = Date.parse('2026-12-13T00:00:00Z');
  const payload = checkJwt(appJwt(4242, privateKey, now));
  assert.equal(payload.iss, '4242');
  assert.equal(payload.iat, now / 1000 - 60);
  assert.ok(payload.exp - payload.iat <= 600);
});

test('compareApp reports missing and too-low permissions and missing events', () => {
  const rows = compareApp({
    permissions: { ...PERMISSIONS, members: undefined, contents: 'read', checks: 'write' },
    events: EVENTS.filter((e) => e !== 'push'),
  });
  const bad = rows.filter((r) => !r.ok).map((r) => `${r.kind} ${r.name} ${r.got}`);
  assert.deepEqual(bad, ['permission contents read', 'permission members null', 'event push null']);
  assert.ok(compareApp(FULL_APP).every((r) => r.ok));
});

test('--verify signs a JWT, calls GET /app and passes a matching App', async (t) => {
  const gh = await fakeAppApi(t, FULL_APP);
  const r = await runCli(['--verify', '--env', verifyEnv(t), '--api-url', gh.url], { input: '' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(gh.seen.length, 1);
  assert.equal(gh.seen[0].payload.iss, '4242');
  assert.match(r.stdout, /^permission\s+contents\s+write\s+write\s+ok$/m);
  assert.match(r.stdout, /^event\s+push\s+on\s+on\s+ok$/m);
  assert.match(r.stdout, /factory-dev-test \(4242\): pass/);
  assertNoSecret(r.stdout + r.stderr);
  assert.ok(!(r.stdout + r.stderr).includes('PRIVATE KEY'));
});

test('--verify reports missing permissions and events and exits 1', async (t) => {
  const gh = await fakeAppApi(t, {
    ...FULL_APP,
    permissions: { ...PERMISSIONS, members: undefined },
    events: EVENTS.slice(1),
  });
  const r = await runCli(['--verify', '--env', verifyEnv(t), '--api-url', gh.url], { input: '' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^permission\s+members\s+read\s+-\s+MISSING$/m);
  assert.match(r.stdout, /^event\s+issues\s+on\s+-\s+MISSING$/m);
  assert.match(r.stdout, /: fail \(2 missing\)/);
});

test('--verify fails cleanly when GitHub refuses the JWT or the env file is incomplete', async (t) => {
  const gh = await fakeAppApi(t, FULL_APP);
  const env = verifyEnv(t);
  writeFileSync(env, readFileSync(env, 'utf8').replace('GITHUB_APP_ID=4242', 'GITHUB_APP_ID=7'));
  const refused = await runCli(['--verify', '--env', env, '--api-url', gh.url], { input: '' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /HTTP 401/);
  writeFileSync(env, 'DEV_LOGIN=1\n');
  const missing = await runCli(['--verify', '--env', env, '--api-url', gh.url], { input: '' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /GITHUB_APP_ID/);
  assertNoSecret(refused.stdout + refused.stderr + missing.stdout + missing.stderr);
});
