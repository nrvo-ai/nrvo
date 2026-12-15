// The OAuth flow against the account object: register, authorize, consent, code exchange, then
// refresh rotation, where reusing a rotated refresh token revokes the grant.

import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { pkceChallenge } from '../src/index.ts';
import { account, devLogin } from './helpers.ts';

const at = (path: string, init?: RequestInit) =>
  SELF.fetch(`http://localhost${path}`, { redirect: 'manual', ...init });
const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});
const form = (body: Record<string, string>): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(body).toString(),
});

describe('OAuth', () => {
  it('serves discovery metadata from the account object', async () => {
    const as = await at('/.well-known/oauth-authorization-server');
    expect(await as.json()).toMatchObject({
      issuer: 'http://localhost',
      scopes_supported: ['test'],
    });
    const pr = await at('/.well-known/oauth-protected-resource/mcp');
    expect(await pr.json()).toMatchObject({ resource: 'http://localhost/mcp' });
  });

  it('issues tokens through consent, rotates refresh tokens and revokes the grant on reuse', async () => {
    const cookie = await devLogin('ann@x.test');
    const redirect = 'http://localhost:3000/cb';
    const reg = await at(
      '/oauth/register',
      json({ redirect_uris: [redirect], client_name: 'Agent' }),
    );
    expect(reg.status).toBe(201);
    const { client_id } = (await reg.json()) as { client_id: string };

    const verifier = 'v'.repeat(43);
    const q = new URLSearchParams({
      client_id,
      redirect_uri: redirect,
      response_type: 'code',
      code_challenge: pkceChallenge(verifier),
      code_challenge_method: 'S256',
      state: 's1',
    });
    const auth = await at(`/oauth/authorize?${q}`);
    expect(auth.status).toBe(302);
    await auth.text();
    const request = new URL(auth.headers.get('location')!).searchParams.get('request')!;

    const decision = await at(
      `/api/oauth/requests/${request}/decision`,
      json({ approve: true }, { cookie, 'sec-fetch-site': 'same-origin' }),
    );
    const { data } = (await decision.json()) as { data: { redirectTo: string } };
    const code = new URL(data.redirectTo).searchParams.get('code')!;

    const tok = await at(
      '/oauth/token',
      form({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: redirect,
        client_id,
      }),
    );
    expect(tok.status).toBe(200);
    const first = (await tok.json()) as { access_token: string; refresh_token: string };
    const actor = await account().resolveActor([['authorization', `Bearer ${first.access_token}`]]);
    expect(actor).toMatchObject({ via: 'mcp', clientName: 'Agent' });

    const refresh = (token: string) =>
      at('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: token, client_id }));
    const r1 = await refresh(first.refresh_token);
    expect(r1.status).toBe(200);
    const second = (await r1.json()) as { access_token: string };
    const reuse = await refresh(first.refresh_token);
    expect(reuse.status).toBe(400);
    expect(await reuse.json()).toMatchObject({ error: 'invalid_grant' });
    expect(
      await account().resolveActor([['authorization', `Bearer ${second.access_token}`]]),
    ).toBeNull();
  });
});
