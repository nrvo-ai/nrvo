// The router: sends an op to the Durable Object that is its home. Ops homed in the account object
// (home null) run there; any other op runs in its home object, after the caller's role in the
// home's team is read from the account object on every call (never cached), and a caller with no
// role is answered not_found before the home object is called.
//
// Naming rule: an object of kind `kind` for id `id` is `ns.idFromName(\`${kind}:${id}\`)` in the
// namespace `RouterEnv.objects[kind]` (objectName); the account object is the singleton
// `idFromName('account')`. A scoped object checks every call's ref against its name.
//
// Errors cross Durable Object RPC as an envelope (OpOutcome), never as a thrown AppError; routeOp
// turns a failure back into an AppError with the same code, message and issues.

import {
  type Actor,
  AppError,
  type ObjectRef,
  type OpName,
  opHome,
  opServes,
  type RpcError,
  type Surface,
  type TeamRole,
  toRpcError,
} from '@nrvo/kernel';
import type { Analytics } from './analytics.ts';

/** What an object's `runOp` returns across RPC. */
export type OpOutcome = { ok: true; data: unknown } | { ok: false; error: RpcError };

/** The account object's RPC surface the router and Worker use. */
export interface AccountRpc {
  resolveActor(headers: [string, string][]): Promise<Actor | null>;
  roleIn(userId: string, teamId: string): Promise<TeamRole | null>;
  runOp(name: string, input: unknown, actor: Actor, surface: Surface): Promise<OpOutcome>;
}

/** A scoped (non-account) object's RPC surface. */
export interface ScopedRpc {
  runOp(
    self: ObjectRef,
    name: string,
    input: unknown,
    actor: Actor,
    role: TeamRole,
    surface: Surface,
  ): Promise<OpOutcome>;
}

// Stubs are typed by the interfaces above: the namespaces' classes are the app's subclasses.
// biome-ignore lint/suspicious/noExplicitAny: any Durable Object class
type Namespace = DurableObjectNamespace<any>;

export interface RouterEnv {
  /** The account object's namespace (AccountObjectBase subclass). */
  ACCOUNT: Namespace;
  /** Object kind → its namespace (ScopedObjectBase subclasses), e.g. `{ team: env.TEAM }`. */
  objects: Record<string, Namespace>;
  /** The team whose role governs access to `home` (throw not_found when there is none). */
  teamOf(home: ObjectRef): Promise<string>;
}

/** The account object's name in its namespace. */
export const ACCOUNT_NAME = 'account';

/** The stub of object `name` in `ns`, typed by the caller (the stub types of `any` are too deep). */
const stubOf = <T>(ns: Namespace, name: string): T => {
  const plain = ns as DurableObjectNamespace;
  return plain.get(plain.idFromName(name)) as unknown as T;
};

export const accountStub = (ns: Namespace): AccountRpc => stubOf<AccountRpc>(ns, ACCOUNT_NAME);

/** The name of `ref`'s object in its namespace: `${kind}:${id}`. */
export const objectName = (ref: ObjectRef): string => `${ref.kind}:${ref.id}`;

/** RouterEnv.teamOf for apps whose scoped objects are teams: `{ kind: 'team', id }` → id. */
export async function teamOfTeam(home: ObjectRef): Promise<string> {
  if (home.kind !== 'team') throw new AppError('not_found', 'Not found.');
  return home.id;
}

/** Run an op body and wrap its result or error for the trip back across RPC. */
export async function outcome(run: () => Promise<unknown>): Promise<OpOutcome> {
  try {
    return { ok: true, data: await run() };
  } catch (e) {
    // toRpcError logs unexpected errors here, in the object, and answers a generic `internal`.
    return { ok: false, error: toRpcError(e) };
  }
}

function unwrap(o: OpOutcome): unknown {
  if (o.ok) return o.data;
  throw new AppError(o.error.code, o.error.message, o.error.issues);
}

/**
 * Run op `name` as `actor` in its home object. No abort signal: it cannot cross a Durable Object
 * call, so long-polls end at their own deadline. `surface` is the caller's: the RPC and MCP routes
 * pass 'web' or 'mcp' from how the caller signed in, never from the request; only server-side
 * code (a Worker route) passes 'internal'.
 */
export async function routeOp(
  env: RouterEnv,
  name: string,
  input: unknown,
  actor: Actor,
  surface: Surface,
  analytics?: Analytics,
): Promise<unknown> {
  // Internal ops (server-side, run as the system) are not product usage: not reported.
  if (!analytics || surface === 'internal') return dispatchOp(env, name, input, actor, surface);
  const started = Date.now();
  const report = (ok: boolean, errorCode: string | null) =>
    analytics.opRan({
      app: analytics.app,
      op: name,
      surface,
      via: actor.via,
      clientName: actor.clientName,
      userId: actor.user.id,
      durationMs: Date.now() - started,
      ok,
      errorCode,
    });
  try {
    const data = await dispatchOp(env, name, input, actor, surface);
    report(true, null);
    return data;
  } catch (e) {
    const rpc = toRpcError(e);
    report(false, rpc.code);
    // Only unexpected failures; the message is the sanitized one (generic for internal).
    if (rpc.code === 'internal')
      analytics.exception(new AppError('internal', rpc.message), {
        op: name,
        userId: actor.user.id,
      });
    throw e;
  }
}

async function dispatchOp(
  env: RouterEnv,
  name: string,
  input: unknown,
  actor: Actor,
  surface: Surface,
): Promise<unknown> {
  // Before anything reads the input: an op the caller's surface cannot call (an internal op from
  // a client, a web-only op from an agent) is not found, whatever the input says.
  if (!opServes(name, surface)) throw new AppError('not_found', `Unknown op ${name}.`);
  const account = accountStub(env.ACCOUNT);
  const home = opHome(name as OpName, input);
  if (!home) return unwrap(await account.runOp(name, input, actor, surface));
  const ns = env.objects[home.kind];
  if (!ns) throw new AppError('not_found', 'Not found.');
  const role = await account.roleIn(actor.user.id, await env.teamOf(home));
  if (!role) throw new AppError('not_found', 'Not found.');
  const stub = stubOf<ScopedRpc>(ns, objectName(home));
  return unwrap(await stub.runOp(home, name, input, actor, role, surface));
}
