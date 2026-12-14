#!/usr/bin/env node

// Smoke check of a deployed Study Worker (README, "Smoke checks"):
//
//   node workers/study/scripts/smoke.mjs --url http://study.<account-id>.localhost:8787
//
// capabilities → create a space → rename it (the index learns it through the outbox) → an agent
// token sees Study's MCP tools and no web-only ones → the OAuth flow (Factory's smoke-oauth.mjs).
// Needs the dev sign-in (DEV_LOGIN=1): it signs in as smoke-study@example.com. Each run creates
// one space and one token (revoked at the end). No secret is printed. Exits 0 when every step
// passes, else 1.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const url = arg('url')?.replace(/\/+$/, '');
if (!url) {
  console.error('usage: smoke.mjs --url <study origin>');
  process.exit(2);
}

let step = 0;
const pass = (what) => console.log(`PASS ${++step} ${what}`);
function fail(what) {
  console.log(`FAIL ${++step} ${what}`);
  process.exit(1);
}

const login = await fetch(`${url}/auth/dev-login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: url },
  body: JSON.stringify({ email: 'smoke-study@example.com' }),
});
if (!login.ok) fail(`dev sign-in refused (${login.status}): is DEV_LOGIN=1 set on this build?`);
const cookie = login.headers
  .getSetCookie()
  .map((c) => c.split(';')[0])
  .join('; ');

/** One op over /api/rpc/<op> as the signed-in person; answers its data or fails the step. */
async function op(name, input, what) {
  const r = await fetch(`${url}/api/rpc/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: url, cookie },
    body: JSON.stringify(input),
  });
  const body = await r.json().catch(() => null);
  if (!body?.ok) fail(`${what}: ${name} answered ${r.status} ${body?.error?.code ?? ''}`);
  return body.data;
}

// 1. Capabilities: the unported areas are reported, so the web app hides them.
const caps = await (await fetch(`${url}/api/capabilities`)).json();
if (caps?.data?.ported?.wiki !== false) fail(`capabilities: ${JSON.stringify(caps?.data)}`);
pass('capabilities report the wiki as not ported');

// 2. Create a space; it is listed.
const code = `S${randomBytes(4).toString('hex').toUpperCase()}`;
const space = await op('spaces.create', { name: `Smoke ${code}`, code }, 'create');
const listed = await op('spaces.list', {}, 'list');
if (!listed.some((s) => s.id === space.id)) fail('spaces.list does not include the new space');
pass(`spaces.create made ${code} and spaces.list includes it`);

// 3. Rename it: the account's index learns the name through the space's outbox.
const name = `Smoke ${code} renamed`;
await op('spaces.update', { spaceId: space.id, name }, 'rename');
const deadline = Date.now() + 5000;
for (;;) {
  const s = (await op('spaces.list', {}, 'list')).find((x) => x.id === space.id);
  if (s?.name === name) break;
  if (Date.now() > deadline) fail(`spaces.list still shows ${s?.name ?? 'nothing'} after 5 s`);
  await new Promise((r) => setTimeout(r, 250));
}
pass('the rename reaches spaces.list');

// 4. A personal access token: MCP lists Study's tools and no web-only ones.
const made = await op('tokens.create', { name: 'smoke' }, 'token');
const r = await fetch(`${url}/mcp`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2025-06-18',
    authorization: `Bearer ${made.token}`,
  },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
});
const text = await r.text();
const data = JSON.parse(text.startsWith('{') ? text : (text.match(/^data: (.*)$/m)?.[1] ?? 'null'));
const tools = (data?.result?.tools ?? []).map((t) => t.name);
await op('tokens.revoke', { tokenId: made.tokenInfo.id }, 'revoke');
if (!tools.includes('spaces_list') || tools.includes('spaces_update'))
  fail(`tools/list: ${tools.join(', ') || 'none'}`);
pass(`MCP with a token lists ${tools.length} tools, spaces_list but not spaces_update`);

// 5. The OAuth flow, as Factory's check runs it.
const here = dirname(fileURLToPath(import.meta.url));
const oauth = spawnSync(
  process.execPath,
  [
    join(here, '../../factory/scripts/smoke-oauth.mjs'),
    '--url',
    url,
    '--expect-tool',
    'spaces_list',
  ],
  { encoding: 'utf8' },
);
const last = oauth.stdout.trim().split('\n').at(-1) ?? '';
if (oauth.status !== 0) fail(`OAuth flow: ${last}`);
pass(`OAuth flow (smoke-oauth.mjs: ${last})`);
