// The Worker's front door: which paths reach the account object, and the cross-site request
// forgery guard on cookie-authenticated writes (sibling Workers on open-compute are same-site).

import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createWorkerApp, mintPat } from '../src/index.ts';
import { account, devLogin } from './helpers.ts';
import { routerEnv, TEST_CONFIG } from './worker.ts';

const ctx = {
  waitUntil: (p: Promise<unknown>) => void p,
  passThroughOnException() {},
} as unknown as ExecutionContext;

/** The test Worker's app with a stand-in for the web app's assets. */
const withAssets = () =>
  createWorkerApp({
    ...TEST_CONFIG,
    env: routerEnv(env),
    assets: { fetch: async () => new Response('web app') } as unknown as Fetcher,
  });

describe('account paths', () => {
  it("the web app's /oauth/consent page is not routed to the account object", async () => {
    const res = await withAssets().fetch(
      new Request('http://localhost/oauth/consent?request=x'),
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('web app');
  });

  it('the OAuth endpoints and discovery still reach the account object', async () => {
    const app = withAssets();
    const meta = await app.fetch(
      new Request('http://localhost/.well-known/oauth-authorization-server'),
      env,
      ctx,
    );
    expect(await meta.json()).toMatchObject({ issuer: 'http://localhost' });
    const reg = await app.fetch(
      new Request('http://localhost/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['http://localhost:3000/cb'] }),
      }),
      env,
      ctx,
    );
    expect(reg.status).toBe(201);
    await reg.text();
  });
});

describe('cookie-authenticated writes', () => {
  const post = (cookie: string, headers: Record<string, string>, body = '{}') =>
    SELF.fetch('http://localhost/api/rpc/account.userCount', {
      method: 'POST',
      headers: { cookie, ...headers },
      body,
    });

  it('accepts same-origin JSON (by Sec-Fetch-Site, or by Origin without it)', async () => {
    const cookie = await devLogin('ann@x.test');
    const cases: Record<string, string>[] = [
      { 'sec-fetch-site': 'same-origin' },
      { origin: 'http://localhost' },
      { 'sec-fetch-site': 'none' },
    ];
    for (const h of cases) {
      const res = await post(cookie, { ...h, 'content-type': 'application/json' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true });
    }
  });

  it('refuses a same-site sibling Worker and a request with no origin information', async () => {
    const cookie = await devLogin('ann@x.test');
    const cases: Record<string, string>[] = [
      { 'sec-fetch-site': 'same-site', origin: 'http://other.dev.localhost' },
      { 'sec-fetch-site': 'cross-site' },
      { origin: 'http://other.dev.localhost' },
      {},
    ];
    for (const h of cases) {
      const res = await post(cookie, { ...h, 'content-type': 'application/json' });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    }
  });

  it('refuses form and text/plain posts', async () => {
    const cookie = await devLogin('ann@x.test');
    // From a sibling page: refused before anything else.
    const sibling = await post(cookie, {
      'sec-fetch-site': 'same-site',
      'content-type': 'application/x-www-form-urlencoded',
    });
    expect(sibling.status).toBe(403);
    await sibling.text();
    // Even same-origin, /api/rpc takes JSON only.
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
      const res = await post(cookie, { 'sec-fetch-site': 'same-origin', 'content-type': type });
      expect(res.status).toBe(415);
      expect(await res.json()).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    }
  });

  it('leaves bearer callers alone', async () => {
    await devLogin('root@x.test');
    const ann = (await account().resolveActor([['cookie', await devLogin('ann@x.test')]]))!;
    const { token } = await runInDurableObject(account(), (obj) =>
      mintPat(obj.db, { userId: ann.user.id, name: 'agent' }),
    );
    const res = await SELF.fetch('http://localhost/api/rpc/account.userCount', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });

  it('the OAuth decision route refuses a same-site request itself', async () => {
    const cookie = await devLogin('ann@x.test');
    // Straight to the account object, past the Worker's guard.
    const res = await account().fetch('http://localhost/api/oauth/requests/oar_x/decision', {
      method: 'POST',
      headers: {
        cookie,
        'sec-fetch-site': 'same-site',
        origin: 'http://other.dev.localhost',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ approve: true }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    // Without Sec-Fetch-Site, an Origin other than the app's is refused too.
    const noSite = await account().fetch('http://localhost/api/oauth/requests/oar_x/decision', {
      method: 'POST',
      headers: { cookie, origin: 'http://other.dev.localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ approve: true }),
    });
    expect(noSite.status).toBe(403);
    await noSite.text();
  });
});
