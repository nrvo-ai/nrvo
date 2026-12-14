// Security headers and serving a built web app, against a temporary dist folder.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { securityHeaders, serveWebApp } from './web.ts';

function dist(): string {
  const dir = mkdtempSync(join(tmpdir(), 'host-web-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>app</title>');
  writeFileSync(join(dir, 'assets', 'main-abc.js'), 'console.log(1)');
  writeFileSync(join(dir, 'robots.txt'), 'User-agent: *');
  return dir;
}

function app(dir: string | undefined, immutableAssets?: boolean) {
  const a = new Hono();
  a.use('*', securityHeaders);
  a.get('/api/x', (c) => c.json({ ok: true }));
  serveWebApp(a, dir, { immutableAssets });
  return a;
}

describe('serveWebApp', () => {
  it('serves files, then index.html for client routes, with the security headers', async () => {
    const a = app(dist());
    const route = await a.request('/sessions/abc');
    expect(route.status).toBe(200);
    expect(await route.text()).toContain('<title>app</title>');
    expect(route.headers.get('x-content-type-options')).toBe('nosniff');
    expect(route.headers.get('referrer-policy')).toBe('same-origin');
    expect(await (await a.request('/robots.txt')).text()).toBe('User-agent: *');
    expect(await (await a.request('/api/x')).json()).toEqual({ ok: true });
  });

  it('serves hashed assets with or without immutableAssets', async () => {
    // immutableAssets sets Cache-Control in serveStatic's onFound, which @hono/node-server calls
    // after it has built the response, so the header does not reach the client today. Kept as it
    // was in AutoLogger's app.ts when this moved here; fixing it is a separate change.
    const dir = dist();
    for (const immutable of [true, false]) {
      const res = await app(dir, immutable).request('/assets/main-abc.js');
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('console.log(1)');
    }
  });

  it('does nothing without a built app', async () => {
    expect((await app(undefined).request('/sessions/abc')).status).toBe(404);
    expect((await app(join(tmpdir(), 'no-such-dist')).request('/')).status).toBe(404);
  });
});
