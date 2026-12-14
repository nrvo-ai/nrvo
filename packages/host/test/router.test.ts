// The router: an op runs in its home object; team ops carry the caller's role from the account
// object, and a caller with no role is turned away before the team object is called.

import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { type Actor, changes } from '@nrvo/kernel';
import { describe, expect, it } from 'vitest';
import {
  AppError,
  mintPat,
  objectName,
  routeOp,
  SELF_KEY,
  teamMembers,
  teams,
} from '../src/index.ts';
import { account, devLogin } from './helpers.ts';
import { notes } from './ops.ts';
import { routerEnv } from './worker.ts';

/** A signed-in non-superadmin user (a superadmin signs in first). */
async function member(email = 'ann@x.test'): Promise<Actor> {
  await devLogin('root@x.test');
  return (await account().resolveActor([['cookie', await devLogin(email)]]))!;
}

async function addTeam(teamId: string, userId?: string, role: 'owner' | 'member' = 'member') {
  await runInDurableObject(account(), async (obj) => {
    await obj.db.insert(teams).values({ id: teamId, name: teamId, createdAt: new Date() });
    if (userId)
      await obj.db.insert(teamMembers).values({ teamId, userId, role, joinedAt: new Date() });
  });
}

const teamStub = (id: string) =>
  env.TEAM.get(env.TEAM.idFromName(objectName({ kind: 'team', id })));

async function rejects(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof AppError) return e;
    throw e;
  }
  throw new Error('expected a rejection');
}

describe('routeOp', () => {
  it('runs an account op in the account object', async () => {
    const ann = await member();
    const out = await routeOp(routerEnv(env), 'account.userCount', {}, ann, 'web');
    expect(out).toEqual({ users: 2, role: null });
  });

  it('runs a team op in its home team object with the caller role', async () => {
    const ann = await member();
    await addTeam('team_a', ann.user.id, 'owner');
    const out = await routeOp(
      routerEnv(env),
      'notes.add',
      { team: 'team_a', id: 'n1', body: 'hi' },
      ann,
      'web',
    );
    expect(out).toEqual({ id: 'n1', role: 'owner' });
    const [rows, logged] = await runInDurableObject(teamStub('team_a'), async (obj) => [
      await obj.db.select().from(notes),
      await obj.db.select().from(changes),
    ]);
    expect(rows).toEqual([{ id: 'n1', body: 'hi' }]);
    expect(logged).toHaveLength(1);
    // Nothing of it in another team's object.
    expect(
      await runInDurableObject(teamStub('team_b'), (obj) => obj.db.select().from(notes)),
    ).toEqual([]);
  });

  it('answers not_found to a non-member before the team object is called', async () => {
    const ann = await member();
    await addTeam('team_a');
    const err = await rejects(
      routeOp(routerEnv(env), 'notes.add', { team: 'team_a', id: 'n1', body: 'x' }, ann, 'web'),
    );
    expect(err.code).toBe('not_found');
    const stored = await runInDurableObject(teamStub('team_a'), (_obj, state) =>
      state.storage.get(SELF_KEY),
    );
    expect(stored).toBeUndefined();
  });

  it('gives a superadmin who is not a member the admin role', async () => {
    const cookie = await devLogin('root@x.test');
    const root = (await account().resolveActor([['cookie', cookie]]))!;
    await addTeam('team_a');
    const out = await routeOp(
      routerEnv(env),
      'notes.add',
      { team: 'team_a', id: 'n1', body: 'x' },
      root,
      'web',
    );
    expect(out).toEqual({ id: 'n1', role: 'admin' });
  });

  it('gives a superadmin no role in a team that does not exist', async () => {
    const root = (await account().resolveActor([['cookie', await devLogin('root@x.test')]]))!;
    await addTeam('team_a');
    expect(await account().roleIn(root.user.id, 'team_a')).toBe('admin');
    expect(await account().roleIn(root.user.id, 'team_nope')).toBeNull();
    const err = await rejects(
      routeOp(routerEnv(env), 'notes.add', { team: 'team_nope', id: 'n1', body: 'x' }, root, 'web'),
    );
    expect(err.code).toBe('not_found');
  });

  it('brings errors back across RPC with their code, message and issues', async () => {
    const ann = await member();
    await addTeam('team_a', ann.user.id);
    const add = { team: 'team_a', id: 'n1', body: 'x' };
    await routeOp(routerEnv(env), 'notes.add', add, ann, 'web');
    const dup = await rejects(routeOp(routerEnv(env), 'notes.add', add, ann, 'web'));
    expect([dup.code, dup.message]).toEqual(['conflict', 'That already exists.']);
    const extra = await rejects(
      routeOp(routerEnv(env), 'notes.add', { ...add, id: 'n2', colour: 'red' }, ann, 'mcp'),
    );
    expect(extra.code).toBe('bad_request');
    expect(extra.issues).toEqual([{ path: 'colour', message: 'Unknown field.' }]);
    const boom = await rejects(
      routeOp(routerEnv(env), 'notes.boom', { team: 'team_a' }, ann, 'web'),
    );
    expect([boom.code, boom.message]).toEqual(['internal', 'Something went wrong on the server.']);
  });

  it('a scoped object answers not_found to a ref other than its own name', async () => {
    const ann = await member();
    const stub = teamStub('team_a');
    const add = { team: 'team_a', id: 'n1', body: 'x' };
    const ok = await stub.runOp(
      { kind: 'team', id: 'team_a' },
      'notes.add',
      add,
      ann,
      'member',
      'web',
    );
    expect(ok.ok).toBe(true);
    const wrong = await stub.runOp(
      { kind: 'team', id: 'team_b' },
      'notes.add',
      { ...add, team: 'team_b', id: 'n2' },
      ann,
      'member',
      'web',
    );
    expect(wrong).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });
});

describe('HTTP', () => {
  it('POST /api/rpc/:op runs the op as the session user', async () => {
    await devLogin('root@x.test');
    const cookie = await devLogin('ann@x.test');
    const res = await SELF.fetch('http://localhost/api/rpc/account.userCount', {
      method: 'POST',
      headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { users: 2, role: null } });
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('answers 401 without credentials and 404 for a team the caller is not in', async () => {
    const anon = await SELF.fetch('http://localhost/api/rpc/account.userCount', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(anon.status).toBe(401);
    await anon.text();
    await devLogin('root@x.test');
    const cookie = await devLogin('ann@x.test');
    await addTeam('team_a');
    const res = await SELF.fetch('http://localhost/api/rpc/notes.add', {
      method: 'POST',
      headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ team: 'team_a', id: 'n1', body: 'x' }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  it('serves /healthz', async () => {
    const res = await SELF.fetch('http://localhost/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('an MCP tool call goes through the router with a PAT', async () => {
    const ann = await member();
    await addTeam('team_a', ann.user.id);
    const { token } = await runInDurableObject(account(), (obj) =>
      mintPat(obj.db, { userId: ann.user.id, name: 'agent' }),
    );
    const call = (name: string, args: unknown, auth = `Bearer ${token}`) =>
      SELF.fetch('http://localhost/mcp', {
        method: 'POST',
        headers: {
          authorization: auth,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
    const res = await call('notes_add', { team: 'team_a', id: 'n1', body: 'x' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { content: { text: string }[]; isError?: boolean };
    };
    expect(body.result.isError).toBeFalsy();
    expect(JSON.parse(body.result.content[0]!.text)).toEqual({ id: 'n1', role: 'member' });
    const denied = (await (
      await call('notes_add', { team: 'team_z', id: 'n1', body: 'x' })
    ).json()) as {
      result: { content: { text: string }[]; isError?: boolean };
    };
    expect(denied.result.isError).toBe(true);
    expect(denied.result.content[0]!.text).toMatch(/^not_found:/);
    const anon = await call('notes_add', {}, 'Bearer alp_nope');
    expect(anon.status).toBe(401);
    expect(anon.headers.get('www-authenticate')).toMatch(/invalid_token/);
    await anon.text();
  });
});

describe('internal ops', () => {
  it('a scoped object runs an internal op as the system, with no role', async () => {
    const team = env.TEAM.get(env.TEAM.idFromName(objectName({ kind: 'team', id: 'team_s' })));
    const self = { kind: 'team', id: 'team_s' };
    expect(
      await team.runSystemOp(self, 'notes.internal', { team: 'team_s', id: 'n1' }, 'GitHub'),
    ).toEqual({ ok: true, data: { id: 'n1', role: null } });
    // Only internal ops: a client op answers as if unknown.
    const out = await team.runSystemOp(
      self,
      'notes.add',
      { team: 'team_s', id: 'n', body: 'b' },
      'GitHub',
    );
    expect(out).toMatchObject({ ok: false, error: { code: 'not_found' } });
    // Its ref is checked as runOp checks it.
    const other = await team.runSystemOp(
      { kind: 'team', id: 'team_x' },
      'notes.internal',
      { team: 'team_x', id: 'n' },
      'GitHub',
    );
    expect(other).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  it('server code runs them with routeOp; RPC and MCP cannot reach them', async () => {
    const ann = await member();
    await addTeam('team_a', ann.user.id, 'owner');
    const input = { team: 'team_a', id: 'n1' };
    expect(await routeOp(routerEnv(env), 'notes.internal', input, ann, 'internal')).toEqual({
      id: 'n1',
      role: 'owner',
    });
    for (const surface of ['web', 'mcp', 'companion'] as const) {
      const e = await rejects(routeOp(routerEnv(env), 'notes.internal', input, ann, surface));
      expect([e.code, e.message]).toEqual(['not_found', 'Unknown op notes.internal.']);
      // Invalid input does not tell a client the op exists either.
      const bad = await rejects(routeOp(routerEnv(env), 'notes.internal', {}, ann, surface));
      expect(bad.code).toBe('not_found');
    }

    const cookie = await devLogin('ann@x.test');
    for (const body of [input, {}]) {
      const res = await SELF.fetch('http://localhost/api/rpc/notes.internal', {
        method: 'POST',
        headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ ok: false, error: { code: 'not_found' } });
    }

    const { token } = await runInDurableObject(account(), (obj) =>
      mintPat(obj.db, { userId: ann.user.id, name: 'agent' }),
    );
    const mcp = async (method: string, params: unknown) =>
      (await (
        await SELF.fetch('http://localhost/mcp', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
      ).json()) as {
        result: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean };
      };
    const listed = await mcp('tools/list', {});
    expect(listed.result.tools!.map((t) => t.name)).not.toContain('notes_internal');
    const called = await mcp('tools/call', { name: 'notes_internal', arguments: input });
    expect(called.result.isError).toBe(true);
    expect(called.result.content![0]!.text).toBe('Unknown tool notes_internal.');
    // A bearer caller on /api/rpc gets the MCP surface: still not found.
    const rpc = await SELF.fetch('http://localhost/api/rpc/notes.internal', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    expect(rpc.status).toBe(404);
    await rpc.text();
  });
});
