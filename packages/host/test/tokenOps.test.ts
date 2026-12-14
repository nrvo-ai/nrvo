// The shared personal access token ops: the secret is shown once, revoking stops the token, and
// a person reaches only their own tokens. Web-only: an agent never mints itself a token.

import { env } from 'cloudflare:test';
import { type Actor, opServes } from '@nrvo/kernel';
import { describe, expect, it } from 'vitest';
import { AppError, routeOp } from '../src/index.ts';
import { account, devLogin } from './helpers.ts';
import { routerEnv } from './worker.ts';

async function person(email: string): Promise<Actor> {
  await devLogin('root@x.test');
  return (await account().resolveActor([['cookie', await devLogin(email)]]))!;
}

const call = (actor: Actor, name: string, input: unknown) =>
  routeOp(routerEnv(env), name as never, input as never, actor, 'web') as Promise<never>;

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof AppError) return e.code;
    throw e;
  }
  return 'ok';
}

describe('token ops', () => {
  it('create returns the secret once, list never shows it', async () => {
    const ann = await person('tok-ann@x.test');
    const made: { token: string; tokenInfo: { id: string; name: string } } = await call(
      ann,
      'tokens.create',
      { name: 'laptop' },
    );
    expect(made.token).toMatch(/\S{20,}/);
    expect(made.tokenInfo.name).toBe('laptop');
    const list: Record<string, unknown>[] = await call(ann, 'tokens.list', {});
    expect(list).toEqual([
      { id: made.tokenInfo.id, name: 'laptop', createdAt: expect.any(String), lastUsedAt: null },
    ]);
    expect(JSON.stringify(list)).not.toContain(made.token);
  });

  it('revoke stops the token', async () => {
    const ann = await person('tok-bo@x.test');
    const made: { token: string; tokenInfo: { id: string } } = await call(ann, 'tokens.create', {
      name: 'ci',
    });
    expect(
      await account().resolveActor([['authorization', `Bearer ${made.token}`]]),
    ).not.toBeNull();
    expect(await call(ann, 'tokens.revoke', { tokenId: made.tokenInfo.id })).toEqual({
      revoked: true,
    });
    expect(await account().resolveActor([['authorization', `Bearer ${made.token}`]])).toBeNull();
    expect(await call(ann, 'tokens.list', {})).toEqual([]);
  });

  it("another user's token cannot be revoked", async () => {
    const ann = await person('tok-cy@x.test');
    const dee = await person('tok-dee@x.test');
    const made: { tokenInfo: { id: string } } = await call(ann, 'tokens.create', { name: 'x' });
    expect(await codeOf(call(dee, 'tokens.revoke', { tokenId: made.tokenInfo.id }))).toBe(
      'not_found',
    );
  });

  it('the ops are web-only', () => {
    for (const name of ['tokens.list', 'tokens.create', 'tokens.revoke']) {
      expect(opServes(name, 'web')).toBe(true);
      expect(opServes(name, 'mcp')).toBe(false);
    }
  });
});
