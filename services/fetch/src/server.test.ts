// The fetch service against the documents module's local fixture server (no internet): hosts
// `*.test` resolve to it, and only its loopback address is allowed.

import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { clearRobotsCache } from '@nrvo/documents/robots';
import {
  type ExtractResult,
  FETCH_META_HEADER,
  type FeedResult,
  type FetchedMeta,
  type ServiceError,
  signRequest,
} from '@nrvo/documents/service';
import {
  type FixtureServer,
  fakeResolver,
  fixtureOnly,
  startFixtureServer,
} from '@nrvo/documents/testing/server';
import { arxivQueryUrl } from '@nrvo/documents/workers/urls';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createFetchServer } from './server.ts';

const SECRET = 'test-secret';
let fixture: FixtureServer;
let server: http.Server;
let base: string;

beforeAll(async () => {
  fixture = await startFixtureServer();
  server = createFetchServer({
    secret: SECRET,
    resolver: fakeResolver(),
    allowAddress: fixtureOnly,
    arxivIntervalMs: 200,
    arxivApiOrigin: fixture.url('export.arxiv.test', ''),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await fixture.close();
});
beforeEach(() => {
  fixture.routes.clear();
  fixture.requests.length = 0;
  clearRobotsCache();
});

async function call(
  path: string,
  body: Uint8Array | object,
  extra: Record<string, string> = {},
  signAt?: number,
) {
  const bytes = body instanceof Uint8Array ? body : new TextEncoder().encode(JSON.stringify(body));
  const sig = await signRequest(SECRET, 'POST', path, bytes, signAt);
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': body instanceof Uint8Array ? 'application/octet-stream' : 'application/json',
      ...sig,
      ...extra,
    },
    body: bytes,
  });
}

const page = (title: string, body: string) =>
  `<html><head><title>${title}</title></head><body><article><h1>${title}</h1><h2>Pricing</h2><p>${body}</p></article></body></html>`;

const req = (url: string, more: object = {}) => ({
  url,
  allowHosts: ['docs.test'],
  accept: ['text/html', 'application/pdf'],
  ...more,
});

describe('signatures', () => {
  it('answers 401 to an unsigned or stale request', async () => {
    const unsigned = await fetch(`${base}/fetch`, { method: 'POST', body: '{}' });
    expect(unsigned.status).toBe(401);
    const stale = await call(
      '/fetch',
      req(fixture.url('docs.test', '/a')),
      {},
      Date.now() - 301_000,
    );
    expect(stale.status).toBe(401);
    expect(fixture.requests).toHaveLength(0);
  });

  it('answers healthz unsigned', async () => {
    const res = await fetch(`${base}/healthz`);
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe('POST /fetch', () => {
  it('fetches an allowed page: bytes and meta (sha256, contentType)', async () => {
    const html = page('Caching', 'Prompt caching costs less.');
    fixture.routes.set('docs.test/a', () => ({ body: html, headers: { etag: '"v1"' } }));
    const res = await call('/fetch', req(fixture.url('docs.test', '/a')));
    expect(res.status).toBe(200);
    const meta = JSON.parse(res.headers.get(FETCH_META_HEADER)!) as FetchedMeta;
    expect(meta).toMatchObject({ contentType: 'text/html', etag: '"v1"', sizeBytes: html.length });
    expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(new TextDecoder().decode(await res.arrayBuffer())).toBe(html);
  });

  it('refuses a host not in allowHosts: 422 code "host", permanent', async () => {
    const res = await call('/fetch', req(fixture.url('evil.test', '/a')));
    expect(res.status).toBe(422);
    expect((await res.json()) as ServiceError).toMatchObject({ code: 'host', permanent: true });
  });

  it('honours robots.txt on a redirect hop: 422 "robots"', async () => {
    fixture.routes.set('docs.test/robots.txt', () => ({
      headers: { 'content-type': 'text/plain' },
      body: 'User-agent: *\nDisallow: /private\n',
    }));
    fixture.routes.set('docs.test/open', () => ({
      status: 302,
      headers: { location: fixture.url('docs.test', '/private/x') },
    }));
    const res = await call('/fetch', req(fixture.url('docs.test', '/open')));
    expect(res.status).toBe(422);
    expect((await res.json()) as ServiceError).toMatchObject({ code: 'robots', permanent: true });
    expect(fixture.requests.some((r) => r.path === '/private/x')).toBe(false);
  });

  it('answers 304 when etag matches', async () => {
    fixture.routes.set('docs.test/a', (r) =>
      r.headers['if-none-match'] === '"v1"' ? { status: 304 } : { body: 'x' },
    );
    const url = fixture.url('docs.test', '/a');
    const res = await call('/fetch', req(url, { etag: '"v1"', conditionalUrl: url }));
    expect(res.status).toBe(304);
  });

  it('tries the next candidate after a 404 (arXiv: HTML, then PDF)', async () => {
    fixture.routes.set('docs.test/b', () => ({ body: page('B', 'second') }));
    const res = await call(
      '/fetch',
      req(fixture.url('docs.test', '/x'), {
        candidates: [fixture.url('docs.test', '/a'), fixture.url('docs.test', '/b')],
      }),
    );
    expect(res.status).toBe(200);
    const meta = JSON.parse(res.headers.get(FETCH_META_HEADER)!) as FetchedMeta;
    expect(meta.finalUrl).toBe(fixture.url('docs.test', '/b'));
  });

  it('answers 422 not permanent for an upstream 503', async () => {
    fixture.routes.set('docs.test/a', () => ({ status: 503 }));
    const res = await call('/fetch', req(fixture.url('docs.test', '/a')));
    expect(res.status).toBe(422);
    expect(((await res.json()) as ServiceError).permanent).toBe(false);
  });
});

describe('POST /extract', () => {
  it('extracts HTML into text and sections (extractor "documents/2")', async () => {
    const res = await call(
      '/extract',
      new TextEncoder().encode(page('Caching', 'Prompt caching costs less.')),
      { 'content-type': 'text/html', 'x-final-url': 'https://docs.test/a' },
    );
    expect(res.status).toBe(200);
    const out = (await res.json()) as ExtractResult;
    expect(out.extractor).toMatch(/^documents\/2\//);
    expect(out.text).toContain('Prompt caching costs less.');
    expect(out.sections.length).toBeGreaterThan(0);
  });

  it('refuses a pathological HTML (too deep): 422 extract_refused', async () => {
    const n = 5000;
    const html = `<html><body>${'<div>'.repeat(n)}deep${'</div>'.repeat(n)}</body></html>`;
    const res = await call('/extract', new TextEncoder().encode(html), {
      'content-type': 'text/html',
      'x-final-url': 'https://docs.test/deep',
    });
    expect(res.status).toBe(422);
    expect((await res.json()) as ServiceError).toMatchObject({
      code: 'extract_refused',
      permanent: true,
    });
  });
});

describe('POST /feed', () => {
  const rss = (link: string) =>
    `<?xml version="1.0"?><rss version="2.0"><channel><title>F</title><item><title>Post</title><link>${link}</link><pubDate>Mon, 14 Dec 2026 10:00:00 GMT</pubDate></item></channel></rss>`;

  it('parses an RSS feed into items; unchanged on a matching etag', async () => {
    fixture.routes.set('docs.test/feed', (r) =>
      r.headers['if-none-match'] === '"f1"'
        ? { status: 304 }
        : {
            headers: { 'content-type': 'application/rss+xml', etag: '"f1"' },
            body: rss('https://docs.test/post'),
          },
    );
    const feed = {
      url: fixture.url('docs.test', '/feed'),
      kind: 'rss',
      allowHosts: ['docs.test'],
      maxItems: 10,
    };
    const first = (await (await call('/feed', feed)).json()) as FeedResult;
    expect(first).toMatchObject({ unchanged: false, etag: '"f1"' });
    if (first.unchanged) throw new Error('unreachable');
    expect(first.items).toEqual([
      {
        url: 'https://docs.test/post',
        title: 'Post',
        publishedAt: '2026-12-14T10:00:00.000Z',
        authors: [],
      },
    ]);
    const again = (await (await call('/feed', { ...feed, etag: '"f1"' })).json()) as FeedResult;
    expect(again).toEqual({ unchanged: true });
  });

  it('spaces two arxiv_query polls at least arxivIntervalMs apart', async () => {
    const times: number[] = [];
    const q = new URL(arxivQueryUrl('cat:cs.CL'));
    fixture.routes.set(`${q.pathname}${q.search}`, () => {
      times.push(Date.now());
      return {
        headers: { 'content-type': 'application/atom+xml' },
        body: '<feed xmlns="http://www.w3.org/2005/Atom"></feed>',
      };
    });
    const feed = { url: 'cat:cs.CL', kind: 'arxiv_query', allowHosts: [], maxItems: 5 };
    const [a, b] = await Promise.all([call('/feed', feed), call('/feed', feed)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(times).toHaveLength(2);
    expect(Math.abs(times[1]! - times[0]!)).toBeGreaterThanOrEqual(190);
  });
});
