// Product analytics: one op_ran event per op with only the allowed fields, errors as exceptions,
// nothing without a key, and a failing PostHog never fails the op.

import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { HTTPException } from 'hono/http-exception';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError, createAnalytics, createWorkerApp, teamMembers, teams } from '../src/index.ts';
import { account, devLogin } from './helpers.ts';
import { routerEnv, TEST_CONFIG } from './worker.ts';

type Sent = { url: string; body: string };
let sent: Sent[];
let failing = false;

beforeEach(() => {
  sent = [];
  failing = false;
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith('https://ph.test')) return real(input, init);
    sent.push({ url, body: String(init?.body) });
    if (failing) throw new Error('posthog down');
    return new Response('{}');
  });
});
afterEach(() => vi.unstubAllGlobals());

async function signedInMember(teamId?: string) {
  await devLogin('root@x.test');
  const cookie = await devLogin('ann@x.test');
  const actor = (await account().resolveActor([['cookie', cookie]]))!;
  if (teamId)
    await runInDurableObject(account(), async (obj) => {
      await obj.db.insert(teams).values({ id: teamId, name: teamId, createdAt: new Date() });
      await obj.db
        .insert(teamMembers)
        .values({ teamId, userId: actor.user.id, role: 'owner', joinedAt: new Date() });
    });
  return { cookie, actor };
}

async function rpc(cookie: string, op: string, input: unknown, on = true) {
  const res = await SELF.fetch(`http://localhost/api/rpc/${op}`, {
    method: 'POST',
    headers: {
      cookie,
      origin: 'http://localhost',
      'content-type': 'application/json',
      ...(on ? { 'x-test-posthog': 'on' } : {}),
    },
    body: JSON.stringify(input),
  });
  const body = (await res.json()) as { ok: boolean; error?: { code: string } };
  // Let the request's waitUntil sends run.
  await new Promise((r) => setTimeout(r, 20));
  return body;
}

const events = () =>
  sent.map((s) => {
    const b = JSON.parse(s.body) as {
      api_key: string;
      batch: { event: string; distinct_id: string; properties: Record<string, unknown> }[];
    };
    return b.batch[0]!;
  });

describe('analytics', () => {
  it('no key sends nothing', async () => {
    const { cookie } = await signedInMember('team_a');
    const out = await rpc(cookie, 'notes.add', { team: 'team_a', id: 'n1', body: 'x' }, false);
    expect(out.ok).toBe(true);
    expect(sent).toEqual([]);
  });

  it('op event carries only the allowed fields', async () => {
    const { cookie, actor } = await signedInMember('team_a');
    await rpc(cookie, 'notes.add', { team: 'team_a', id: 'card-secret-1', body: 'private words' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe('https://ph.test/batch/');
    const [e] = events();
    expect(e!.event).toBe('op_ran');
    expect(e!.distinct_id).toBe(actor.user.id);
    expect(Object.keys(e!.properties).sort()).toEqual(
      [
        'app',
        'op',
        'surface',
        'via',
        'clientName',
        'userId',
        'durationMs',
        'ok',
        'errorCode',
      ].sort(),
    );
    expect(e!.properties).toMatchObject({
      app: 'Test',
      op: 'notes.add',
      surface: 'web',
      via: 'web',
      ok: true,
      errorCode: null,
    });
    expect(sent[0]!.body).not.toContain('card-secret-1');
    expect(sent[0]!.body).not.toContain('private words');
  });

  it('failed op reports its code', async () => {
    const { cookie } = await signedInMember(); // not a member of team_x
    const out = await rpc(cookie, 'notes.add', { team: 'team_x', id: 'n1', body: 'x' });
    expect(out.error?.code).toBe('not_found');
    expect(events()[0]!.properties).toMatchObject({ ok: false, errorCode: 'not_found' });
  });

  it('analytics failure never fails the op', async () => {
    const { cookie } = await signedInMember('team_a');
    failing = true;
    const out = await rpc(cookie, 'notes.add', { team: 'team_a', id: 'n1', body: 'x' });
    expect(out.ok).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it('internal error becomes an exception event', async () => {
    const { cookie } = await signedInMember('team_a');
    const out = await rpc(cookie, 'notes.boom', { team: 'team_a' });
    expect(out.error?.code).toBe('internal');
    const ex = events().find((e) => e.event === '$exception');
    expect(ex?.properties.op).toBe('notes.boom');
    expect(ex?.properties).toHaveProperty('$exception_message');
    expect(ex?.properties).toHaveProperty('$exception_type');
  });

  it('exceptions never carry raw error text', async () => {
    const { cookie } = await signedInMember('team_a');
    await rpc(cookie, 'notes.boom', { team: 'team_a' });
    expect(sent.map((x) => x.body).join()).not.toContain('secret detail');
  });

  it("exception() sends an AppError's message only when its code is internal", () => {
    const out: string[] = [];
    const a = createAnalytics({ key: 'phc_test', host: 'https://ph.test', app: 'Test' }, () =>
      out.push('sent'),
    );
    a.exception(new AppError('internal', 'Something went wrong on the server.'), {});
    a.exception(new AppError('not_found', 'Card "my secret plan" not found.'), {});
    const bodies = sent.map((x) => JSON.parse(x.body).batch[0].properties.$exception_message);
    expect(bodies).toEqual(['Something went wrong on the server.', 'Unexpected error']);
    expect(out).toHaveLength(2);
  });

  it('a bad request is not an exception', async () => {
    const { cookie } = await signedInMember('team_a');
    const out = await rpc(cookie, 'notes.add', { team: 'team_a', id: 5 });
    expect(out.error?.code).toBe('bad_request');
    expect(events().map((e) => e.event)).toEqual(['op_ran']);
    expect(events()[0]!.properties).toMatchObject({ ok: false, errorCode: 'bad_request' });
  });

  it('onError answers an HTTPException as it is and sends no exception; other errors send name only', async () => {
    const mk = (err: Error) =>
      createWorkerApp({
        ...TEST_CONFIG,
        env: routerEnv(env),
        posthog: { key: 'phc_test', host: 'https://ph.test' },
        assets: {
          fetch: async () => {
            throw err;
          },
        } as unknown as Fetcher,
      });
    const ctx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException() {} };
    const teapot = await mk(new HTTPException(418, { message: 'teapot' })).fetch(
      new Request('http://localhost/page'),
      env,
      ctx as unknown as ExecutionContext,
    );
    expect(teapot.status).toBe(418);
    expect(sent).toEqual([]);
    const res = await mk(new Error('user-supplied-key')).fetch(
      new Request('http://localhost/page'),
      env,
      ctx as unknown as ExecutionContext,
    );
    expect(res.status).toBe(500);
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).not.toContain('user-supplied-key');
    expect(events()[0]!.event).toBe('$exception');
  });
});
