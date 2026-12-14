#!/usr/bin/env node

// Registers Factory's GitHub App with GitHub's manifest flow, so nothing is typed into GitHub's
// form and no secret passes through a terminal or a chat.
//
//   node workers/factory/scripts/register-github-app.mjs \
//     --url http://factory.<account-id>.localhost:8787 --webhook https://smee.io/<channel>
//
// It serves one page on 127.0.0.1 that posts the App's manifest to GitHub. You confirm the name
// on GitHub; GitHub sends the browser back here with a one-time code, and the script exchanges it
// for the App's credentials:
// - the private key, client secret and webhook secret are merged into the secrets file (mode 600);
// - the App id, slug and client id (not secret) go to app.env beside it, for the build.
// Options: --org <login> (register under an organization you own), --name <app name> (unique on
// GitHub), --secrets <path> (default ~/.config/nrvo-factory/secrets.json), --no-open.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    url: { type: 'string' },
    webhook: { type: 'string' },
    org: { type: 'string' },
    name: { type: 'string' },
    secrets: { type: 'string', default: join(homedir(), '.config/nrvo-factory/secrets.json') },
    'no-open': { type: 'boolean', default: false },
  },
});

const fail = (message) => {
  console.error(`register-github-app: ${message}`);
  process.exit(1);
};

if (!args.url) fail('--url is required: Factory’s public URL (FACTORY_PUBLIC_URL)');
const publicUrl = args.url.replace(/\/+$/, '');
if (!/^https?:\/\//.test(publicUrl)) fail('--url must start with http:// or https://');
const local = /\.localhost(:\d+)?$|^https?:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(publicUrl);
if (!args.webhook && local) {
  fail(
    '--webhook is required for a .localhost URL: GitHub cannot reach it (use a https://smee.io channel)',
  );
}
const webhookUrl = args.webhook ?? `${publicUrl}/hooks/github`;
if (!/^https:\/\//.test(webhookUrl)) fail('--webhook must be an https:// URL');
const name = args.name ?? `nrvo-factory-${randomBytes(3).toString('hex')}`;
if (name.length > 34) fail('--name must be at most 34 characters');

const state = randomBytes(16).toString('hex');

const server = createServer(async (req, res) => {
  const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (reqUrl.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(startPage());
    return;
  }
  if (reqUrl.pathname !== '/callback') {
    res.writeHead(404).end();
    return;
  }
  const code = reqUrl.searchParams.get('code');
  if (reqUrl.searchParams.get('state') !== state || !code) {
    res
      .writeHead(400, { 'content-type': 'text/plain' })
      .end('State mismatch or no code; nothing was saved.');
    return;
  }
  try {
    const app = await convert(code);
    save(app);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      page(`<h1>Registered ${esc(app.slug)}</h1><p>Credentials saved. You can close this tab.</p>`),
    );
    console.log(`\nRegistered GitHub App "${app.name}" (https://github.com/apps/${app.slug}).`);
    console.log(`Secrets merged into ${args.secrets}; App id, slug and client id in ${envPath()}.`);
    console.log(
      '\nNext: rebuild with those settings and redeploy (README.md, Deploy to open-compute):',
    );
    console.log(`  set -a; . ${envPath()}; set +a`);
    console.log(
      '  npm run build -w @nrvo/factory && npm run deploy -w @nrvo/factory -- --secrets-file',
      args.secrets,
    );
    console.log('Then open Factory, Setup, and choose Install.');
  } catch (error) {
    res
      .writeHead(502, { 'content-type': 'text/plain' })
      .end(`Registration failed: ${error.message}`);
    console.error(`register-github-app: ${error.message}`);
    process.exitCode = 1;
  }
  server.close();
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  const start = `http://127.0.0.1:${port}/`;
  manifest.redirect_url = `${start}callback`;
  console.log(
    `Open ${start} to register "${name}" on GitHub${args.org ? ` under ${args.org}` : ''}.`,
  );
  console.log('Waiting for GitHub to send you back (Ctrl-C to stop)…');
  if (!args['no-open']) {
    const opener =
      process.platform === 'darwin'
        ? 'open'
        : process.platform === 'win32'
          ? 'explorer'
          : 'xdg-open';
    spawn(opener, [start], { stdio: 'ignore', detached: true })
      .on('error', () => {})
      .unref();
  }
});

// Settings from README.md, "Register a GitHub App". Installation and installation-repositories
// events are always sent to an App and cannot be listed here.
const manifest = {
  name,
  url: publicUrl,
  hook_attributes: { url: webhookUrl, active: true },
  redirect_url: '', // set once the port is known
  callback_urls: [`${publicUrl}/github/setup`],
  setup_url: `${publicUrl}/github/setup`,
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
};

function startPage() {
  const action = args.org
    ? `https://github.com/organizations/${encodeURIComponent(args.org)}/settings/apps/new?state=${state}`
    : `https://github.com/settings/apps/new?state=${state}`;
  return page(`<h1>Register Factory’s GitHub App</h1>
<p>Name <b>${esc(name)}</b>${args.org ? ` under <b>${esc(args.org)}</b>` : ''}; webhooks to
<code>${esc(webhookUrl)}</code>; setup and callback <code>${esc(publicUrl)}/github/setup</code>.</p>
<form method="post" action="${esc(action)}">
<input type="hidden" name="manifest" value="${esc(JSON.stringify(manifest))}">
<button type="submit">Continue on GitHub</button>
</form>`);
}

async function convert(code) {
  const res = await fetch(
    `https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`,
    {
      method: 'POST',
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    },
  );
  if (!res.ok) throw new Error(`GitHub answered ${res.status} to the code exchange`);
  const app = await res.json();
  for (const key of ['id', 'slug', 'client_id', 'client_secret', 'pem', 'webhook_secret']) {
    if (!app[key]) throw new Error(`GitHub's answer has no ${key}`);
  }
  return app;
}

function save(app) {
  mkdirSync(dirname(args.secrets), { recursive: true, mode: 0o700 });
  const secrets = existsSync(args.secrets) ? JSON.parse(readFileSync(args.secrets, 'utf8')) : {};
  Object.assign(secrets, {
    GITHUB_APP_PRIVATE_KEY: app.pem,
    GITHUB_APP_CLIENT_SECRET: app.client_secret,
    GITHUB_WEBHOOK_SECRET: app.webhook_secret,
  });
  writeFileSync(args.secrets, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 });
  chmodSync(args.secrets, 0o600);
  writeFileSync(
    envPath(),
    `GITHUB_APP_ID=${app.id}\nGITHUB_APP_SLUG=${app.slug}\nGITHUB_APP_CLIENT_ID=${app.client_id}\n`,
    { mode: 0o600 },
  );
}

function envPath() {
  return join(dirname(args.secrets), 'app.env');
}

function page(body) {
  return `<!doctype html><meta charset="utf-8"><title>Factory GitHub App</title>
<body style="font:16px system-ui;max-width:40rem;margin:3rem auto">${body}</body>`;
}

function esc(text) {
  return String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
