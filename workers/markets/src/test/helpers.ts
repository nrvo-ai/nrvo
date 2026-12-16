// Shared test helpers: sign-up, op calls through the router, error codes, direct access to an
// object's database, and a fake analysis service over the contract fixtures' entities. Each test
// runs on fresh Durable Objects (the pool's isolated storage).

import { env, runInDurableObject } from 'cloudflare:test';
import { ACCOUNT_NAME, objectName, routeOp, upsertUser, users } from '@nrvo/host';
import { type Actor, type Db, type Surface, toRpcError } from '@nrvo/kernel';
import { count } from 'drizzle-orm';
import entities from '../../../../services/analysis/contract-fixtures/entities.json' with {
  type: 'json',
};
import { type AnalysisService, AnalysisServiceError } from '../analysis/client.ts';
import type { EntityHit } from '../analysis/contract.ts';
import { routerEnv } from '../index.ts';

export const account = () => env.ACCOUNT.get(env.ACCOUNT.idFromName(ACCOUNT_NAME));

export const deskObject = (deskId: string) =>
  env.DESK.get(env.DESK.idFromName(objectName({ kind: 'desk', id: deskId })));

/** Run `fn` against the account object's database. */
export const inAccount = <T>(fn: (db: Db) => Promise<T>): Promise<T> =>
  runInDurableObject(account(), (obj) => fn(obj.db));

/** Run `fn` against desk `deskId`'s object database. */
export const inDesk = <T>(deskId: string, fn: (db: Db) => Promise<T>): Promise<T> =>
  runInDurableObject(deskObject(deskId), (obj) => fn(obj.db));

/** The first account ever becomes an active superadmin: the harness takes that seat first. */
const FIRST_ACCOUNT = 'first@markets.test';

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

/** The error an op call answers, as the RPC and MCP routes send it (toRpcError). */
export const errorOf = (p: Promise<unknown>) =>
  p.then(
    () => ({ code: 'ok', message: '' }),
    (e: unknown) => {
      const { code, message } = toRpcError(e);
      return { code, message };
    },
  );

export const codeOf = (p: Promise<unknown>) => errorOf(p).then((e) => e.code);

/** The caller's personal desk (their personal team's id). */
export async function personalDesk(actor: Actor): Promise<string> {
  const desks = (await call(actor, 'desks.list', {})) as { deskId: string; name: string }[];
  const own = desks.find((d) => d.name.endsWith('(personal)'));
  if (!own) throw new Error('no personal desk');
  return own.deskId;
}

/** The fixture entities' ids by their first attribute's value (a ticker, else a name). */
export const FIXTURE_IDS: Record<string, string> = Object.fromEntries(
  entities.map((e) => [e.attrs[0]!.value, e.id]),
);

/** Today's fact for `attr` of fixture entity `e` (the one without valid_to). */
const fact = (e: (typeof entities)[number], attr: string) =>
  e.attrs.find((a) => a.attr === attr && !('valid_to' in a));
const current = (e: (typeof entities)[number], attr: string): string | null =>
  fact(e, attr)?.value ?? null;

const hitOf = (e: (typeof entities)[number], score: number): EntityHit => ({
  id: e.id,
  kind: e.kind,
  ticker: current(e, 'ticker'),
  name: current(e, 'name'),
  score,
  // As the service seeds them: a fact without known_at is backfilled.
  backfilled: [fact(e, 'ticker'), fact(e, 'name')].some((a) => a && !('known_at' in a)),
});

/**
 * A fake analysis service over contract-fixtures/entities.json: lookups by id (with `aliases`,
 * old id → live id) and a search like the service's (exact ticker 3, name prefix 2, name contains
 * 1). Other calls fail as unreachable.
 */
export function fixtureAnalysis(aliases: Record<string, string> = {}): AnalysisService {
  const unreachable = async (): Promise<never> => {
    throw new AnalysisServiceError('unreachable', 'not in this fake', false);
  };
  return {
    async entities(req) {
      if ('ids' in req)
        return req.ids.flatMap((id) => {
          const e = entities.find((x) => x.id === (aliases[id] ?? id));
          return e ? [hitOf(e, 0)] : [];
        });
      const q = req.q.trim().toLowerCase();
      return entities
        .map((e) => {
          const ticker = current(e, 'ticker')?.toLowerCase();
          const name = current(e, 'name')?.toLowerCase() ?? '';
          const score = ticker === q ? 3 : name.startsWith(q) ? 2 : name.includes(q) ? 1 : 0;
          return hitOf(e, score);
        })
        .filter((h) => h.score > 0)
        .sort((a, b) => b.score - a.score || (a.name ?? '').localeCompare(b.name ?? ''))
        .slice(0, req.limit ?? 10);
    },
    startIngest: unreachable,
    startRun: unreachable,
    getRun: unreachable,
    read: unreachable,
    query: unreachable,
    schema: unreachable,
  };
}
