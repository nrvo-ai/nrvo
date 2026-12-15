// The ops registry. Every capability is defined once here and dispatched from HTTP RPC, MCP tools
// and sockets. An op runs inside the Durable Object that is its home (`OpDef.home`), against that
// object's storage: the hosting object passes its handles in as an `OpEnv`, so nothing here holds
// a database.

import { z } from 'zod';
import type { Bus, Topic } from './bus.ts';
import { issuePath, type Via } from './contract.ts';
import { AppError, forbidden } from './errors.ts';
import { newScopedId } from './home.ts';
import { newId } from './ids.ts';
import type {
  BusMessage,
  ChangeEntity,
  Db,
  OpInputs,
  OpName,
  OpParsed,
  OpResult,
  Register,
} from './register.ts';
import { changes } from './schema.ts';

/** Op name → Zod input schema, set by the variant once at module load (schemas, not data). */
let opInputs = {} as OpInputs;

export function useOpInputs(inputs: OpInputs): void {
  opInputs = inputs;
}

/** Other names a variant accepts for input fields (alias → field). */
let inputAliases: Readonly<Record<string, string>> = {};

export function useInputAliases(aliases: Readonly<Record<string, string>>): void {
  inputAliases = aliases;
}

const inputSchema = (name: OpName): z.ZodType => {
  const schema = (opInputs as Record<string, z.ZodType | undefined>)[name];
  if (!schema) throw new Error(`op ${name} has no input schema`);
  return schema;
};

/**
 * Where an op may be called from. 'web' (browser RPC), 'mcp' (MCP tools and bearer RPC) and
 * 'companion' are client-facing: the host picks one from how the caller arrived, never from the
 * request. 'internal' is for server-side code only (a Worker route, an object): an op whose
 * surfaces are `['internal']` runs only when executeOp is called with 'internal', is in no
 * listing of a public surface and answers not_found, like an unknown op, everywhere else.
 * 'internal' is never combined with another surface (defineOp throws).
 */
export type Surface = 'web' | 'mcp' | 'companion' | 'internal';

/** A member's role in a team. */
export type TeamRole = 'owner' | 'admin' | 'member';

/** A Durable Object: its class's kind (e.g. `team`) and its name (e.g. the team id). */
export type ObjectRef = { kind: string; id: string };

/** A device credential's binding, as the variant defines it (Register `device`). */
export type Device = Register extends { device: infer D } ? D : { id: string };

export interface ActorUser {
  id: string;
  email: string;
  name: string;
  isSuperadmin: boolean;
  status: 'pending' | 'active' | 'disabled';
}

export interface Actor {
  user: ActorUser;
  via: Via;
  /** MCP client / PAT name / device name, for attribution. */
  clientName: string | null;
  tokenId: string | null;
  /** Set for hardware devices. */
  device: Device | null;
}

/**
 * The actor of writes no person made (a GitHub webhook applied, a scheduled check): `via:
 * 'system'`, recorded with no actor id and `clientName` as its attribution. Server-side code only:
 * executeOp runs a system actor on the internal surface alone.
 */
export function systemActor(clientName: string): Actor {
  return {
    user: { id: '', email: '', name: 'system', isSuperadmin: false, status: 'active' },
    via: 'system',
    clientName,
    tokenId: null,
    device: null,
  };
}

/** What the hosting Durable Object passes to executeOp. */
export interface OpEnv {
  /** The object's database (Drizzle over its own SQLite storage). */
  db: Db;
  /** The object's storage; the op body runs in one `storage.transaction`. */
  storage: DurableObjectStorage;
  /** The object's in-memory bus; messages are published to it after commit. */
  bus: Bus;
  /** This object's ref; null for the account object. Ops homed elsewhere answer not_found. */
  self: ObjectRef | null;
  /** The caller's role in this object's team, as the router read it from the account object. */
  role?: TeamRole | null;
  /** The object's op queue (createOpQueue, made once per object): one op transaction at a time. */
  queue: OpQueue;
}

/** Runs tasks one at a time, in call order; a failed task does not stop the ones after it. */
export interface OpQueue {
  run<T>(task: () => Promise<T>): Promise<T>;
}

/**
 * A per-object op queue. Each op's transaction runs through it, so a second op's transaction
 * never starts while another is open in the same object, even if a `run` waits on something
 * other than storage (workerd's `storage.transaction` holds other events off as well; this keeps
 * the guarantee in the kernel). `prepare` and long-poll waiting stay outside it. An op must not
 * call executeOp on its own object from `run`: it would wait on itself.
 */
export function createOpQueue(): OpQueue {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run(task) {
      const next = tail.then(task);
      tail = next.catch(() => {});
      return next;
    },
  };
}

export interface RecordChange {
  entity: ChangeEntity;
  entityId: string;
  kind: 'create' | 'update' | 'delete';
  summary: string;
  /** Null for a team-level change, which gives teamId instead. */
  showId: string | null;
  teamId?: string | null;
  sessionId?: string | null;
  before?: unknown;
  after?: unknown;
  revertOf?: string;
}

export interface Ctx {
  actor: Actor;
  /** The object's database; every query in `run` is part of the op's transaction. */
  db: Db;
  op: OpName;
  /** The caller's role in this object's team (null: none, or not a team object). */
  role: TeamRole | null;
  /** Shared by every change this op call records; `changes.groupId` undoes them together. */
  groupId: string;
  /** Append to the change log in the current transaction. */
  record(change: RecordChange): Promise<string>;
  /** `record` for many changes in a few INSERTs (bulk writes); returns their ids in order. */
  recordMany(changes: RecordChange[]): Promise<string[]>;
  /** Queue a realtime message; delivered only after the transaction commits. */
  publish(topic: Topic, message: BusMessage): void;
  /**
   * Queue slow external work (e.g. deleting stored files) to run after the transaction commits.
   * Skipped when the op fails; best effort: errors are logged, never thrown to the caller. With
   * `required`, the call answers the task's error instead of the op's result (after every task
   * ran; the committed writes stay): for follow-up work the caller must know failed, such as
   * creating the object a new index row names. The caller may retry; the task must be idempotent.
   */
  afterCommit(task: () => Promise<void>, opts?: { required?: boolean }): void;
}

export interface OpDef<N extends OpName, P = undefined> {
  name: N;
  /** Written for humans and agents alike; becomes the MCP tool description. */
  description: string;
  kind: 'read' | 'write';
  surfaces: readonly Surface[];
  /** When true, pending (unapproved) users may call it. */
  allowPending?: boolean;
  /** The object the op runs in, from its parsed input; null or absent: the account object. */
  home?: (input: OpParsed<N>) => ObjectRef | null;
  /**
   * Slow external work (e.g. a fetch) done BEFORE the op's transaction opens. Authorize here
   * too; `run` must re-authorize. The result is passed to `run` as its third argument.
   */
  prepare?(actor: Actor, input: OpParsed<N>): Promise<P>;
  /**
   * The op body, in one storage transaction of its home object. Wait only on `ctx.db` (the
   * object's storage) here: external I/O (fetch, timers) and RPC calls to other objects belong in
   * `prepare` or `afterCommit`. Other ops of this object wait while `run` is open, and a throw
   * rolls back everything it wrote.
   */
  run(ctx: Ctx, input: OpParsed<N>, prepared: P): Promise<OpResult<N, OpParsed<N>>>;
  /**
   * Optional long-poll. Called before the transaction, so it can start listening on the object's
   * bus and miss nothing. After commit, `wait(result)` returns a promise that resolves when the
   * answer may have changed, on timeout or on `signal` abort, and the op runs again in a fresh
   * transaction (unless aborted); null answers at once. Waiting writes nothing and opens no
   * transaction; it may make short reads outside the op queue (Factory's inbox reads the agent's
   * topic), which can see another op's uncommitted state, so they must be idempotent and only
   * decide whether to wait. `cancel` is always called at the end.
   */
  watch?(
    input: OpParsed<N>,
    bus: Bus,
    signal?: AbortSignal,
  ): OpWatch<OpResult<N, OpParsed<N>>> | null;
}

export interface OpWatch<R> {
  wait(result: R): Promise<void> | null;
  cancel(): void;
}

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous registry
const registry = new Map<OpName, OpDef<any, any>>();

export function defineOp<N extends OpName, P = undefined>(def: OpDef<N, P>): OpDef<N, P> {
  if (registry.has(def.name)) throw new Error(`duplicate op ${def.name}`);
  if (def.surfaces.includes('internal') && def.surfaces.length > 1)
    throw new Error(`op ${def.name}: the internal surface cannot be combined with another`);
  registry.set(def.name, def);
  return def;
}

export function getOp(name: string): OpDef<OpName> | undefined {
  return registry.get(name as OpName);
}

/** Whether op `name` exists and may be called on `surface` (what executeOp checks first). */
export function opServes(name: string, surface: Surface): boolean {
  return registry.get(name as OpName)?.surfaces.includes(surface) ?? false;
}

export function listOps(surface?: Surface): OpDef<OpName>[] {
  return [...registry.values()].filter((o) => !surface || o.surfaces.includes(surface));
}

/** Strip generated / non-restorable columns before storing a row snapshot. */
export function snapshot<T extends Record<string, unknown>>(row: T | null | undefined): unknown {
  if (!row) return null;
  const { search: _s, ...rest } = row as T & { search?: unknown };
  return rest;
}

/** The op's home for `input`; an input it cannot place (home throws) has none, so not_found. */
function homeOf<N extends OpName>(
  op: OpDef<N, unknown>,
  input: OpParsed<N>,
): ObjectRef | null | undefined {
  try {
    return op.home?.(input) ?? null;
  } catch {
    return undefined;
  }
}

/**
 * The home of op `name` for raw `input`, for the router to pick the Durable Object to call (null:
 * the account object). Parses the input as executeOp does (aliases, schema) and throws what it
 * would: unknown op or invalid input is bad_request / not_found. An input `home` cannot place
 * (home throws, e.g. a malformed scoped id) is not_found "Not found.", never null: null means the
 * op lives in the account object.
 */
export function opHome(name: OpName, rawInput: unknown): ObjectRef | null {
  const op = registry.get(name);
  if (!op) throw new AppError('not_found', `Unknown op ${name}.`);
  const input = inputSchema(name).parse(withAliasesResolved(name, rawInput ?? {})) as OpParsed<
    typeof name
  >;
  const home = homeOf(op as OpDef<typeof name, unknown>, input);
  if (home === undefined) throw new AppError('not_found', 'Not found.');
  return home;
}

const sameRef = (a: ObjectRef | null | undefined, b: ObjectRef | null): boolean =>
  a === undefined ? false : a === null || b === null ? a === b : a.kind === b.kind && a.id === b.id;

/** Runs op `name` in the object `env` describes; the result type follows the input (OpResult). */
export async function executeOp<N extends OpName, I = unknown>(
  env: OpEnv,
  name: N,
  rawInput: I,
  actor: Actor,
  surface: Surface,
  signal?: AbortSignal,
): Promise<OpResult<N, I>> {
  const op = registry.get(name) as OpDef<N, unknown> | undefined;
  if (!op || !opServes(name, surface)) throw new AppError('not_found', `Unknown op ${name}.`);
  // The system acts only through server-side code (internal ops), never as a client.
  if (actor.via === 'system' && surface !== 'internal')
    throw new AppError('not_found', `Unknown op ${name}.`);
  if (actor.user.status === 'disabled') throw forbidden('This account is disabled.');
  if (actor.user.status === 'pending' && !op.allowPending) {
    throw forbidden('This account is waiting for approval by an administrator.');
  }
  const nul = nulPaths(rawInput);
  if (nul.length)
    throw new AppError(
      'bad_request',
      'Text may not contain NUL characters (\\u0000).',
      nul.map((path) => ({ path, message: 'Remove the NUL character (\\u0000).' })),
    );
  const raw = withAliasesResolved(name, rawInput);
  if (surface === 'mcp') {
    const unknown = unknownFields(name, raw);
    if (unknown.length) {
      const fields = [
        ...Object.keys(objectShape(name)!),
        ...opInputAliases(name).map(([alias]) => alias),
      ];
      throw new AppError(
        'bad_request',
        `${toolName(name)} has no field${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}; it takes ${fields.join(', ')}.`,
        unknown.map((path) => ({ path, message: 'Unknown field.' })),
      );
    }
  }
  const input = inputSchema(name).parse(surfaceDefaults(name, raw, surface)) as OpParsed<N>;
  // An op sent to an object that is not its home (a hand-edited id naming another team) must not
  // confirm that anything exists.
  if (!sameRef(homeOf(op, input), env.self)) throw new AppError('not_found', 'Not found.');
  const prepared = op.prepare ? await op.prepare(actor, input) : undefined;

  const watch = op.watch?.(input, env.bus, signal);
  try {
    const result = await runInTransaction(env, op, input, actor, prepared);
    // The op returned the shape its parsed input asked for, which is the one `I` names.
    const waiting = watch?.wait(result);
    if (!waiting) return result as OpResult<N, I>;
    await waiting;
    if (signal?.aborted) return result as OpResult<N, I>;
    return (await runInTransaction(env, op, input, actor, prepared)) as OpResult<N, I>;
  } finally {
    watch?.cancel();
  }
}

/**
 * Characters of JSON a compact listing returns at most per call, so one call stays within a few
 * thousand tokens; the page stops early and the caller continues from its next offset.
 */
export const COMPACT_MAX_CHARS = 24_000;

/** The longest prefix of `items` (at least one) whose JSON fits in COMPACT_MAX_CHARS. */
export function fitCompact<T>(items: T[]): T[] {
  let size = 0;
  for (const [i, item] of items.entries()) {
    size += JSON.stringify(item).length + 1;
    if (size > COMPACT_MAX_CHARS && i > 0) return items.slice(0, i);
  }
  return items;
}

/** The MCP tool name of op `name` (`cards.list` → `cards_list`). */
const toolName = (name: OpName) => name.replaceAll('.', '_');

/** The fields of op `name`'s input object, or undefined when its input is not one object. */
function objectShape(name: OpName): Record<string, unknown> | undefined {
  const schema = inputSchema(name);
  return schema instanceof z.ZodObject ? schema.shape : undefined;
}

/**
 * The [alias, field] pairs op `name` accepts (useInputAliases): aliases of the fields its input
 * object has, unless it has a field of the alias's name itself.
 */
export function opInputAliases(name: OpName): [alias: string, field: string][] {
  const shape = objectShape(name);
  if (!shape) return [];
  return Object.entries(inputAliases).filter(
    ([alias, field]) => field in shape && !(alias in shape),
  );
}

/** `raw` with each alias op `name` accepts renamed to its field; both given is bad_request. */
function withAliasesResolved(name: OpName, raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  let out = raw as Record<string, unknown>;
  for (const [alias, field] of opInputAliases(name)) {
    if (!(alias in out)) continue;
    if (out[field] !== undefined)
      throw new AppError(
        'bad_request',
        `Pass ${alias} or ${field}, not both: they are the same field.`,
        [{ path: alias, message: `Same as ${field}.` }],
      );
    const { [alias]: value, ...rest } = out;
    out = { ...rest, [field]: value };
  }
  return out;
}

/**
 * Top-level fields of `raw` that op `name` does not take. Parsing would drop them silently, so an
 * agent passing a filter the tool lacks would think it applied.
 */
function unknownFields(name: OpName, raw: unknown): string[] {
  const shape = objectShape(name);
  if (!shape || !raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.keys(raw).filter((k) => !(k in shape));
}

export function hasCompactOption(name: OpName): boolean {
  const schema = inputSchema(name);
  return schema instanceof z.ZodObject && 'compact' in schema.shape;
}

/**
 * MCP callers (agents) get the compact result of ops with a `compact` option unless they pass
 * `compact` themselves; `compact: false` still returns the full record. Other callers keep
 * `compact: false` as the default.
 */
function surfaceDefaults(name: OpName, rawInput: unknown, surface: Surface): unknown {
  const input = rawInput ?? {};
  if (surface !== 'mcp' || !hasCompactOption(name)) return input;
  if (typeof input !== 'object' || Array.isArray(input)) return input;
  if ((input as { compact?: unknown }).compact !== undefined) return input;
  return { ...input, compact: true };
}

/**
 * Paths of every string (value or key) in an op's raw input that contains U+0000. Refused for
 * every op before parsing: NUL truncates text in many clients and the old Postgres platform could
 * not store it, so data stays portable between them.
 */
function nulPaths(value: unknown, path: PropertyKey[] = [], out: string[] = []): string[] {
  if (typeof value === 'string') {
    if (value.includes('\0')) out.push(issuePath(path) || '(input)');
  } else if (Array.isArray(value)) {
    for (const [i, v] of value.entries()) nulPaths(v, [...path, i], out);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k.includes('\0')) out.push(issuePath([...path, k]));
      nulPaths(v, [...path, k], out);
    }
  }
  return out;
}

/** Changes per INSERT: a Durable Object statement binds at most 100 values (20 columns each). */
const CHANGES_PER_INSERT = 5;

async function runInTransaction<N extends OpName>(
  env: OpEnv,
  op: OpDef<N, unknown>,
  input: OpParsed<N>,
  actor: Actor,
  prepared: unknown,
): Promise<OpResult<N, OpParsed<N>>> {
  const name = op.name;
  const outbox: [Topic, BusMessage][] = [];
  const tasks: { task: () => Promise<void>; required: boolean }[] = [];
  // In a scoped object, change and group ids name it, so an op on a change id (undo) is routed
  // home like any entity id; the account object (self null) keeps plain ids.
  const idOf = (prefix: string) => (env.self ? newScopedId(prefix, env.self) : newId(prefix));
  const groupId = idOf('grp');
  let seq = 0;
  const ctx: Ctx = {
    actor,
    db: env.db,
    op: name,
    role: env.role ?? null,
    groupId,
    publish: (topic, message) => outbox.push([topic, message]),
    afterCommit: (task, opts) => tasks.push({ task, required: opts?.required === true }),
    async record(c) {
      const [id] = await ctx.recordMany([c]);
      return id!;
    },
    async recordMany(list) {
      const at = new Date();
      const rows = list.map((c) => ({
        id: idOf('chg'),
        at,
        // The clock does not advance inside a request, so `seq` keeps record order (undo needs it).
        seq: seq++,
        // The system's writes have no actor (systemActor).
        actorId: actor.via === 'system' ? null : actor.user.id,
        via: actor.via,
        clientName: actor.clientName,
        tokenId: actor.tokenId,
        op: name,
        entity: c.entity,
        entityId: c.entityId,
        kind: c.kind,
        summary: c.summary.slice(0, 500),
        sessionId: c.sessionId ?? null,
        showId: c.showId,
        teamId: c.teamId ?? null,
        before: c.before ?? null,
        after: c.after ?? null,
        revertOf: c.revertOf ?? null,
        groupId,
      }));
      for (let i = 0; i < rows.length; i += CHANGES_PER_INSERT)
        await env.db.insert(changes).values(rows.slice(i, i + CHANGES_PER_INSERT));
      return rows.map((r) => r.id);
    },
  };
  // One storage transaction holds the op's writes and its change-log entries: a throw rolls back
  // every write made through the object's storage (and so through `db`) since it opened.
  // The queue keeps other ops of this object out until it ends (see createOpQueue).
  const result = await env.queue.run(() =>
    env.storage.transaction(() => op.run(ctx, input, prepared)),
  );
  // Bulk writes record one change per row; send each identical message (e.g. invalidate) once.
  const sent = new Set<string>();
  for (const [topic, message] of outbox) {
    const key = `${topic} ${JSON.stringify(message)}`;
    if (sent.has(key)) continue;
    sent.add(key);
    env.bus.publish(topic, message);
  }
  let failed: { error: unknown } | null = null;
  for (const { task, required } of tasks) {
    try {
      await task();
    } catch (e) {
      console.warn(`${name}: after-commit task failed: ${(e as Error).message}`);
      if (required && !failed) failed = { error: e };
    }
  }
  if (failed) throw failed.error;
  return result;
}
