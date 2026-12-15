#!/usr/bin/env node

// Smoke check of a deployed Study Worker (README, "Smoke checks"):
//
//   node workers/study/scripts/smoke.mjs --url http://study.<account-id>.localhost:8787
//
// capabilities → create a space → rename it (the index learns it through the outbox) → an agent
// token sees Study's MCP tools and no web-only ones → the OAuth flow (Factory's smoke-oauth.mjs)
// → a document on example.com fetched through services/fetch (DocFetchFlow) → found by its words
// → a space page and a team page linking each other (the team index) → wiki.search finds it.
// Steps 6–7 need the fetch service running with this Worker's FETCH_SECRET, and the internet.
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
const ported = caps?.data?.ported;
if (ported?.documents !== true || ported?.wiki !== true || ported?.recordings !== false)
  fail(`capabilities: ${JSON.stringify(caps?.data)}`);
pass('capabilities report documents and the wiki ported, recordings not yet');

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

// 6. A manager trusts example.com, proposes its page and approves it; the fetch Workflow runs
// through services/fetch, and jobs.list waitSec holds until it ends.
await op(
  'sources.save',
  { spaceId: space.id, sources: [{ kind: 'domain', value: 'example.com', trust: 'primary' }] },
  'allowlist',
);
const proposed = await op(
  'documents.propose',
  { spaceId: space.id, url: 'https://example.com/' },
  'propose',
);
const documentId = proposed.document.id;
if (proposed.document.status !== 'approved')
  await op('documents.approve', { documentId }, 'approve');
const waitUntil = Date.now() + 120_000;
for (;;) {
  const pending = await op(
    'jobs.list',
    { spaceId: space.id, documentId, status: ['queued', 'running'], waitSec: 25 },
    'wait',
  );
  if (!pending.length) break;
  if (Date.now() > waitUntil) fail(`jobs still pending after 2 min: ${JSON.stringify(pending)}`);
}
const read = await op('documents.read', { documentId }, 'read');
if (!read.snapshot) {
  const jobs = await op('jobs.list', { spaceId: space.id, documentId }, 'jobs');
  fail(
    `no snapshot: fetchError ${read.document.fetchError ?? 'none'}; jobs ${JSON.stringify(jobs)}`,
  );
}
const textOf = (read.sections ?? []).map((x) => x.text).join(' ');
// The page's title is "Example Domain"; its text says what the domain is for.
if (!/example domain/i.test(read.document.title ?? '') || !/documentation/i.test(textOf))
  fail(`read: title ${read.document.title}; text ${textOf.slice(0, 200)}`);
pass(
  `example.com fetched and extracted (${read.snapshot.chars} characters, ${read.outline.length} sections)`,
);

// 7. Its words find it (FTS5).
const found = await op('documents.find', { spaceId: space.id, query: 'example domain' }, 'find');
if (!found.hits.some((h) => h.documentId === documentId))
  fail(`documents.find "example domain": ${JSON.stringify(found.hits.slice(0, 3))}`);
pass(`documents.find "example domain" returns it (${found.hits.length} hit(s))`);

// 8. A space page and a team page link each other: each shows the other's backlink once the team
// index has the space page (its outbox), and lint finds no unresolved link.
const spaceTitle = `Smoke concept ${code}`;
const teamTitle = `Smoke shared ${code}`;
const teamPage = await op(
  'wiki.upsert',
  {
    teamId: space.teamId,
    kind: 'concept',
    title: teamTitle,
    bodyMd: `Shared. See [[${spaceTitle}]].`,
  },
  'team page',
);
const spacePage = await op(
  'wiki.upsert',
  {
    spaceId: space.id,
    kind: 'concept',
    title: spaceTitle,
    bodyMd: `Smoke pages are flamingoes of testing. See [[${teamTitle}]].`,
  },
  'space page',
);
const linked = (page, from) => page.backlinks.some((b) => b.id === from);
let teamGot = null;
for (let i = 0; i < 20; i++) {
  teamGot = await op('wiki.get', { pageId: teamPage.id }, 'team page get');
  if (linked(teamGot, spacePage.id)) break;
  await new Promise((r) => setTimeout(r, 500));
}
if (!linked(teamGot, spacePage.id)) fail('the team page lists no backlink from the space page');
const spaceGot = await op('wiki.get', { pageId: spacePage.id }, 'space page get');
if (!linked(spaceGot, teamPage.id)) fail('the space page lists no backlink from the team page');
const lint = await op('wiki.lint', { spaceId: space.id }, 'lint');
if (lint.unresolved.length) fail(`wiki.lint unresolved: ${JSON.stringify(lint.unresolved)}`);
pass('a space page and a team page link each other: backlinks both ways, lint clean');

// 9. wiki.search finds the space page by a word of its body (FTS5, stemmed).
const search = await op('wiki.search', { spaceId: space.id, query: 'flamingo' }, 'search');
if (search.hits[0]?.pageId !== spacePage.id)
  fail(`wiki.search "flamingo": ${JSON.stringify(search.hits.slice(0, 3))}`);
pass(`wiki.search "flamingo" finds the space page (${search.hits.length} hit(s))`);
