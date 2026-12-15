#!/usr/bin/env node

// OAuth smoke check (README, "Smoke checks"): can an MCP client that signs in with OAuth connect
// to a deployed Factory (or any app on @nrvo/host, such as Study on Workers)? It walks the flow a client such as a claude.ai connector takes, with the
// person's part (the consent page's Approve) done through the same consent API the page calls:
//
//   node workers/factory/scripts/smoke-oauth.mjs --url http://factory.<account-id>.localhost:8787
//   node workers/factory/scripts/smoke-oauth.mjs --url http://study.<account-id>.localhost:8787 \
//     --expect-tool spaces_list
//
// register a client → authorize (signed in) → the consent page is served → the request reads back
// → approve → exchange the code (PKCE) → MCP initialize and tools/list with the access token, which
// must list --expect-tool (default cards_list, Factory's) and no web-only tokens_list.
// Needs the dev sign-in (DEV_LOGIN=1): it signs in as smoke-oauth@example.com. Each run registers
// one client and leaves its grant; no token is printed. Exits 0 when every step passes, else 1.

import { createHash, randomBytes } from 'node:crypto';

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const url = arg('url')?.replace(/\/+$/, '');
if (!url) {
  console.error('usage: smoke-oauth.mjs --url <app origin> [--expect-tool <tool name>]');
  process.exit(2);
}
const expectTool = arg('expect-tool') ?? 'cards_list';

let step = 0;
function pass(what) {
  console.log(`PASS ${++step} ${what}`);
}
function fail(what) {
  console.log(`FAIL ${++step} ${what}`);
  process.exit(1);
}

const login = await fetch(`${url}/auth/dev-login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: url },
  body: JSON.stringify({ email: 'smoke-oauth@example.com' }),
});
if (!login.ok) fail(`dev sign-in refused (${login.status}): is DEV_LOGIN=1 set on this build?`);
const cookie = login.headers
  .getSetCookie()
  .map((c) => c.split(';')[0])
  .join('; ');

// 1. Register a client.
const redirect = 'http://127.0.0.1:9/cb';
const reg = await fetch(`${url}/oauth/register`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ redirect_uris: [redirect], client_name: 'Smoke OAuth' }),
});
const clientId = reg.ok ? (await reg.json()).client_id : null;
if (!clientId) fail(`register answered ${reg.status}`);
pass('client registered');

// 2. Authorize while signed in: the host sends the browser to the consent page.
const verifier = randomBytes(32).toString('base64url');
const state = randomBytes(8).toString('hex');
const q = new URLSearchParams({
  client_id: clientId,
  redirect_uri: redirect,
  response_type: 'code',
  code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  code_challenge_method: 'S256',
  state,
  resource: `${url}/mcp`,
});
const auth = await fetch(`${url}/oauth/authorize?${q}`, {
  headers: { cookie },
  redirect: 'manual',
});
const consentUrl = auth.headers.get('location') ?? '';
if (!consentUrl.startsWith(`${url}/oauth/consent?request=`))
  fail(`authorize answered ${auth.status} → ${consentUrl || 'no Location'}`);
const requestId = new URL(consentUrl).searchParams.get('request');
pass('authorize sends the browser to /oauth/consent');

// 3. The consent page itself is served (the web app's SPA).
const page = await fetch(consentUrl, { headers: { cookie } });
if (page.status !== 200 || !page.headers.get('content-type')?.includes('text/html'))
  fail(`consent page answered ${page.status} ${page.headers.get('content-type')}`);
await page.text();
pass('consent page served');

// 4. The page's read of the request.
const consentApi = (path, init = {}) =>
  fetch(`${url}/api/oauth/requests/${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', origin: url, cookie },
  }).then((r) => r.json());
const info = await consentApi(encodeURIComponent(requestId));
if (!info.ok || info.data.clientName !== 'Smoke OAuth')
  fail(`request read: ${JSON.stringify(info.error ?? info.data)}`);
pass('consent request reads back');

// 5. Approve.
const decision = await consentApi(`${encodeURIComponent(requestId)}/decision`, {
  method: 'POST',
  body: JSON.stringify({ approve: true }),
});
const back = decision.ok ? new URL(decision.data.redirectTo) : null;
const code = back?.searchParams.get('code');
if (!code || back.searchParams.get('state') !== state)
  fail(`decision: ${JSON.stringify(decision.error ?? 'no code or wrong state')}`);
pass('approved; redirected back with the code and state');

// 6. Exchange the code.
const tok = await fetch(`${url}/oauth/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: redirect,
    client_id: clientId,
  }),
});
const accessToken = tok.ok ? (await tok.json()).access_token : null;
if (!accessToken) fail(`token answered ${tok.status}`);
pass('code exchanged for an access token');

// 7. MCP with the token.
let rpcId = 0;
const mcp = async (method, params = {}) => {
  const r = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const text = await r.text();
  const data = text.startsWith('{') ? text : (text.match(/^data: (.*)$/m)?.[1] ?? 'null');
  return { status: r.status, json: JSON.parse(data) };
};
const init = await mcp('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'smoke-oauth', version: '0' },
});
if (init.status !== 200 || !init.json?.result) fail(`MCP initialize answered ${init.status}`);
const names = ((await mcp('tools/list')).json?.result?.tools ?? []).map((t) => t.name);
if (!names.includes(expectTool) || names.includes('tokens_list'))
  fail(`tools/list: ${names.join(', ') || 'none'}`);
pass(`MCP tools/list as the user (${names.length} tools, no web-only ones)`);
