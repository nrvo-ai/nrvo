// Shared test helpers: sign-up, op calls through the router, error codes and direct access to
// an object's database. Each test runs on fresh Durable Objects (the pool's isolated storage), so
// there is no database to reset.

import { env, runInDurableObject } from 'cloudflare:test';
import {
  ACCOUNT_NAME,
  createAuthSession,
  objectName,
  routeOp,
  upsertUser,
  users,
} from '@nrvo/host';
import { type Actor, type Db, newScopedId, type Surface } from '@nrvo/kernel';
import { count } from 'drizzle-orm';
import type { Steps } from '../flows/github-event.ts';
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

/** A team object's ref. */
export const teamRef = (teamId: string) => ({ kind: 'team', id: teamId });

/** A new id of an entity in team `teamId`'s object (`card_team.<teamId>.<random>`). */
export const idIn = (teamId: string, prefix: string) => newScopedId(prefix, teamRef(teamId));

/**
 * Set (or with null, clear) a Worker setting as the account object sees it (its `this.env`).
 * Settings are bindings read on each call, so a test changes them on the live object.
 */
export const setAccountSetting = (
  name:
    | 'GITHUB_APP_SLUG'
    | 'GITHUB_APP_CLIENT_ID'
    | 'DEV_LOGIN'
    | 'NODE_ENV'
    | 'FACTORY_GITHUB_ACCOUNTS'
    | 'FACTORY_GITHUB_USERS',
  value: string | null,
) =>
  runInDurableObject(account(), (obj) => {
    const e = (obj as unknown as { env: Record<string, unknown> }).env;
    if (value === null) delete e[name];
    else e[name] = value;
  });

/** A session cookie signing `actor` in on the web, as the browser sends it. */
export const cookieOf = async (actor: Actor) =>
  `factory_session=${await runInDurableObject(account(), (obj) => createAuthSession(obj.db, actor.user.id))}`;

/** A virtual clock for inlineStep: each wait for an event moves it on by the wait's timeout. */
let skewMs = 0;
export const inlineClock = () => Date.now() + skewMs;

/** A Workflow step that runs each step once, at once; no event ever arrives (each wait times out). */
export const inlineStep: Steps = {
  do: (async (_name: string, a: unknown, b: unknown) =>
    (typeof a === 'function' ? a : (b as () => unknown))()) as Steps['do'],
  waitForEvent: (async (_name: string, options: { timeout?: unknown }) => {
    skewMs += Number(options.timeout ?? 0);
    const e = new Error('Execution timed out (inline step)');
    e.name = 'WorkflowTimeoutError';
    throw e;
  }) as Steps['waitForEvent'],
  sleep: async () => {},
};
