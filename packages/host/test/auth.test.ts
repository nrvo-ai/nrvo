// Sign-in and credentials in the account object: dev login → session cookie → actor; PATs.

import { runInDurableObject, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { mintPat } from '../src/index.ts';
import { account, devLogin } from './helpers.ts';

describe('dev login', () => {
  it('creates a user and a session cookie the account object resolves', async () => {
    const res = await SELF.fetch('http://localhost/auth/dev-login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'Ann@Example.com', name: 'Ann' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    const { data } = (await res.json()) as { data: { userId: string } };
    const cookies = res.headers.getSetCookie();
    const session = cookies.find((c) => c.startsWith('tst_session='));
    expect(session).toMatch(/HttpOnly/i);
    const actor = await account().resolveActor([['cookie', session!.split(';')[0]!]]);
    expect(actor).toMatchObject({
      user: { id: data.userId, email: 'ann@example.com', name: 'Ann', status: 'active' },
      via: 'web',
      tokenId: null,
    });
    // The first account becomes a superadmin.
    expect(actor!.user.isSuperadmin).toBe(true);
  });

  it('a second sign-in is the same user; a later account is not a superadmin', async () => {
    await devLogin('first@x.test');
    const a = await account().resolveActor([['cookie', await devLogin('bob@x.test')]]);
    const b = await account().resolveActor([['cookie', await devLogin('BOB@x.test')]]);
    expect(b!.user.id).toBe(a!.user.id);
    expect(a!.user.isSuperadmin).toBe(false);
  });

  it('logout ends the session', async () => {
    const cookie = await devLogin('ann@x.test');
    const res = await SELF.fetch('http://localhost/auth/logout', {
      method: 'POST',
      headers: { cookie, origin: 'http://localhost' },
    });
    expect(res.status).toBe(200);
    await res.text();
    expect(await account().resolveActor([['cookie', cookie]])).toBeNull();
  });

  it('no credentials, or an unknown session, resolve to nobody', async () => {
    expect(await account().resolveActor([])).toBeNull();
    expect(await account().resolveActor([['cookie', 'tst_session=als_nope']])).toBeNull();
  });

  it('a malformed session cookie is signed out, not an error', async () => {
    expect(await account().resolveActor([['cookie', 'tst_session=%E0%A4%A']])).toBeNull();
    const res = await SELF.fetch('http://localhost/api/rpc/account.userCount', {
      method: 'POST',
      headers: {
        cookie: 'tst_session=%E0%A4%A',
        origin: 'http://localhost',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(res.status).toBe(401);
    await res.text();
  });

  it('is refused on a request addressed to a host other than this machine', async () => {
    for (const host of ['http://factory.example.com', 'http://10.0.0.5']) {
      const res = await SELF.fetch(`${host}/auth/dev-login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'ann@x.test' }),
      });
      expect(res.status).toBe(404);
      await res.text();
    }
    for (const host of ['http://127.0.0.1', 'http://[::1]', 'http://factory.dev.localhost']) {
      const res = await SELF.fetch(`${host}/auth/dev-login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'ann@x.test' }),
      });
      expect(res.status).toBe(200);
      await res.text();
    }
  });
});

describe('personal access tokens', () => {
  it('a PAT from mintPat resolves with via mcp', async () => {
    const cookie = await devLogin('ann@x.test');
    const ann = (await account().resolveActor([['cookie', cookie]]))!;
    const { token, row } = await runInDurableObject(account(), (obj) =>
      mintPat(obj.db, { userId: ann.user.id, name: 'laptop' }),
    );
    expect(token).toMatch(/^alp_/);
    const actor = await account().resolveActor([['authorization', `Bearer ${token}`]]);
    expect(actor).toMatchObject({
      user: { id: ann.user.id },
      via: 'mcp',
      clientName: 'laptop',
      tokenId: row.id,
    });
    expect(await account().resolveActor([['authorization', 'Bearer alp_wrong']])).toBeNull();
  });
});
