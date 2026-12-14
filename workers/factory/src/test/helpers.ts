// Shared test helpers: sign-up, op calls through the router, error codes and direct access to
// an object's database. Each test runs on fresh Durable Objects (the pool's isolated storage), so
// there is no database to reset.

import { env, runInDurableObject } from 'cloudflare:test';
import { ACCOUNT_NAME, objectName, routeOp, upsertUser, users } from '@nrvo/host';
import type { Actor, Db, Surface } from '@nrvo/kernel';
import { count } from 'drizzle-orm';
import { routerEnv } from '../index.ts';

export const account = () => env.ACCOUNT.get(env.ACCOUNT.idFromName(ACCOUNT_NAME));

export const teamObject = (teamId: string) =>
  env.TEAM.get(env.TEAM.idFromName(objectName({ kind: 'team', id: teamId })));

/** Run `fn` against the account object's database. */
export const inAccount = <T>(fn: (db: Db) => Promise<T>): Promise<T> =>
  runInDurableObject(account(), (obj) => fn(obj.db));

/** Run `fn` against team `teamId`'s object database. */
export const inTeam = <T>(teamId: string, fn: (db: Db) => Promise<T>): Promise<T> =>
  runInDurableObject(teamObject(teamId), (obj) => fn(obj.db));

/**
 * The first account ever becomes an active superadmin (the host's bootstrap). Tests sign up as
 * ordinary people, so the harness takes that seat first.
 */
const FIRST_ACCOUNT = 'first@factory.test';

export async function signUp(email: string, via: Actor['via'] = 'web'): Promise<Actor> {
  const u = await runInDurableObject(account(), async (obj) => {
    const [{ n }] = (await obj.db.select({ n: count() }).from(users)) as [{ n: number }];
    if (n === 0) await upsertUser(obj.host, { email: FIRST_ACCOUNT, name: 'first' });
    return upsertUser(obj.host, { email, name: email.split('@')[0]! });
  });
  return {
    user: {
      id: u.id,
      email: u.email,
      name: u.name,
      isSuperadmin: u.isSuperadmin,
      status: u.status,
    },
    via,
    clientName: via === 'mcp' ? 'Test Agent' : null,
    tokenId: null,
    device: null,
  };
}

/** Run op `op` as `actor` through the router, as the Worker's RPC and MCP routes do. */
export const call = (
  actor: Actor,
  op: string,
  input: unknown,
  surface: Surface = 'web',
  // biome-ignore lint/suspicious/noExplicitAny: test helper over every op's output
): Promise<any> => routeOp(routerEnv(env), op, input, actor, surface);

export const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? String(e),
  );
