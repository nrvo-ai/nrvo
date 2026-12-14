// The ops registry. Every capability is defined once here and dispatched from HTTP RPC,
// MCP tools and the Companion socket.

import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { publish, type Topic } from './bus.ts';
import { issuePath, type Via } from './contract.ts';
import { db } from './db.ts';
import { AppError, forbidden } from './errors.ts';
import { newId } from './ids.ts';
import type {
  BusMessage,
  ChangeEntity,
  OpInputs,
  OpName,
  OpParsed,
  OpResult,
  Register,
  Tx,
} from './register.ts';
import { changes } from './schema.ts';

/** Op name → Zod input schema, set by the variant (configureKernel) before ops run. */
let opInputs = {} as OpInputs;

export function useOpInputs(inputs: OpInputs): void {
  opInputs = inputs;
}

/** Other names a variant accepts for input fields (alias → field), set by configureKernel. */
let inputAliases: Readonly<Record<string, string>> = {};

export function useInputAliases(aliases: Readonly<Record<string, string>>): void {
  inputAliases = aliases;
}

const inputSchema = (name: OpName): z.ZodType => {
  const schema = (opInputs as Record<string, z.ZodType | undefined>)[name];
  if (!schema) throw new Error(`op ${name} has no input schema`);
  return schema;
};

export type Surface = 'web' | 'mcp' | 'companion';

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
  /** Set for hardware devices (AutoLogger: a Companion device bound to one show). */
  device: Device | null;
}

export interface RecordChange {
  entity: ChangeEntity;
  entityId: string;
  kind: 'create' | 'update' | 'delete';
  summary: string;
  /** Null for a team-level change (a team wiki page), which gives teamId instead. */
  showId: string | null;
  /** The team, for team-level changes (and changes that move a page between show and team). */
  teamId?: string | null;
  sessionId?: string | null;
  before?: unknown;
  after?: unknown;
  revertOf?: string;
}

export interface Ctx {
  actor: Actor;
  db: Tx;
  op: OpName;
  /** Shared by every change this op call records; `changes.revertGroup` undoes them together. */
  groupId: string;
  /** Append to the change log in the current transaction. */
  record(change: RecordChange): Promise<string>;
  /** `record` for many changes in a few INSERTs (bulk writes); returns their ids in order. */
  recordMany(changes: RecordChange[]): Promise<string[]>;
  /** Queue a realtime message; delivered only after the transaction commits. */
  publish(topic: Topic, message: BusMessage): void;
  /**
   * Queue slow external cleanup (e.g. deleting S3 objects) to run after the transaction commits,
   * so no connection or lock is held meanwhile. Skipped when the op fails; best effort: errors
   * are logged, never thrown to the caller.
   */
  afterCommit(task: () => Promise<void>): void;
}

export interface OpDef<N extends OpName, P = undefined> {
  name: N;
  /** Written for humans and agents alike; becomes the MCP tool description. */
  description: string;
  kind: 'read' | 'write';
  surfaces: readonly Surface[];
  /** When true, pending (unapproved) users may call it. */
  allowPending?: boolean;
  /**
   * Slow external work (e.g. running yt-dlp) done BEFORE the op's transaction opens, so no
   * connection or lock is held meanwhile. Authorize here too; `run` must re-authorize.
   * The result is passed to `run` as its third argument.
   */
  prepare?(actor: Actor, input: OpParsed<N>): Promise<P>;
  run(ctx: Ctx, input: OpParsed<N>, prepared: P): Promise<OpResult<N, OpParsed<N>>>;
  /**
   * Optional long-poll. Called before the transaction, so it can start listening and miss
   * nothing. After commit, `wait(result)` returns a promise that resolves when the answer may
   * have changed, on timeout or on `signal` abort, and the op runs again in a fresh transaction
   * (unless aborted); null answers at once. Waiting must not touch the database, so a waiting
   * request holds no transaction or pooled connection. `cancel` is always called at the end.
   */
  watch?(input: OpParsed<N>, signal?: AbortSignal): OpWatch<OpResult<N, OpParsed<N>>> | null;
}

export interface OpWatch<R> {
  wait(result: R): Promise<void> | null;
  cancel(): void;
}

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous registry
const registry = new Map<OpName, OpDef<any, any>>();

export function defineOp<N extends OpName, P = undefined>(def: OpDef<N, P>): OpDef<N, P> {
  if (registry.has(def.name)) throw new Error(`duplicate op ${def.name}`);
  registry.set(def.name, def);
  return def;
}

export function getOp(name: string): OpDef<OpName> | undefined {
  return registry.get(name as OpName);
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

/** Runs op `name`; the result type follows the input (see OpResult; unknown input: either). */
export async function executeOp<N extends OpName, I = unknown>(
  name: N,
  rawInput: I,
  actor: Actor,
  surface: Surface,
  signal?: AbortSignal,
): Promise<OpResult<N, I>> {
  const op = registry.get(name) as OpDef<N, unknown> | undefined;
  if (!op?.surfaces.includes(surface)) throw new AppError('not_found', `Unknown op ${name}.`);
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
  const prepared = op.prepare ? await op.prepare(actor, input) : undefined;

  const watch = op.watch?.(input, signal);
  try {
    const result = await runInTransaction(op, input, actor, prepared);
    // The op returned the shape its parsed input asked for, which is the one `I` names.
    const waiting = watch?.wait(result);
    if (!waiting) return result as OpResult<N, I>;
    await waiting;
    if (signal?.aborted) return result as OpResult<N, I>;
    return (await runInTransaction(op, input, actor, prepared)) as OpResult<N, I>;
  } finally {
    watch?.cancel();
  }
}

/**
 * Characters of JSON a compact listing (search, moments.search) returns at most per call, so one
 * call stays within a few thousand tokens; the page stops early and the caller continues from its
 * next offset.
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

/** The MCP tool name of op `name` (`events.list` → `events_list`). */
const toolName = (name: OpName) => name.replaceAll('.', '_');

/** The fields of op `name`'s input object, or undefined when its input is not one object. */
function objectShape(name: OpName): Record<string, unknown> | undefined {
  const schema = inputSchema(name);
  return schema instanceof z.ZodObject ? schema.shape : undefined;
}

/**
 * The [alias, field] pairs op `name` accepts (KernelConfig.inputAliases): aliases of the fields
 * its input object has, unless it has a field of the alias's name itself.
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
 * agent passing a filter the tool lacks (e.g. events_list fromSec) would think it applied.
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
 * `compact` themselves; `compact: false` still returns the full record. RPC and Companion callers
 * keep `compact: false` as the default.
 */
function surfaceDefaults(name: OpName, rawInput: unknown, surface: Surface): unknown {
  const input = rawInput ?? {};
  if (surface !== 'mcp' || !hasCompactOption(name)) return input;
  if (typeof input !== 'object' || Array.isArray(input)) return input;
  if ((input as { compact?: unknown }).compact !== undefined) return input;
  return { ...input, compact: true };
}

/**
 * Paths of every string (value or key) in an op's raw input that contains U+0000. Postgres
 * cannot store NUL in text or jsonb, so it is refused for every op before parsing.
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

async function runInTransaction<N extends OpName>(
  op: OpDef<N, unknown>,
  input: OpParsed<N>,
  actor: Actor,
  prepared: unknown,
): Promise<OpResult<N, OpParsed<N>>> {
  const name = op.name;
  const outbox: [Topic, BusMessage][] = [];
  const tasks: (() => Promise<void>)[] = [];
  const groupId = newId('grp');
  const result = await db.transaction(async (tx) => {
    const ctx: Ctx = {
      actor,
      db: tx,
      op: name,
      groupId,
      publish: (topic, message) => outbox.push([topic, message]),
      afterCommit: (task) => tasks.push(task),
      async record(c) {
        const [id] = await ctx.recordMany([c]);
        return id!;
      },
      async recordMany(list) {
        const rows = list.map((c) => ({
          id: newId('chg'),
          // Wall clock, not now(): changes in one transaction keep their order (undo relies on it).
          at: sql`clock_timestamp()`,
          actorId: actor.user.id,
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
        // Chunked to stay under the Postgres bind-parameter limit.
        for (let i = 0; i < rows.length; i += 1000)
          await tx.insert(changes).values(rows.slice(i, i + 1000));
        // Tell the scope's clients their change log moved (the variant says how).
        for (const c of list) {
          const hint = changeHint?.(c);
          if (hint) outbox.push(hint);
        }
        return rows.map((r) => r.id);
      },
    };
    return op.run(ctx, input, prepared);
  });
  // Bulk writes record one change per row; send each identical message (e.g. invalidate) once.
  const sent = new Set<string>();
  for (const [topic, message] of outbox) {
    const key = `${topic} ${JSON.stringify(message)}`;
    if (sent.has(key)) continue;
    sent.add(key);
    publish(topic, message);
  }
  for (const task of tasks) {
    try {
      await task();
    } catch (e) {
      console.warn(`${name}: after-commit task failed: ${(e as Error).message}`);
    }
  }
  return result;
}

/**
 * The realtime message (and its topic) that tells a scope's clients their change log moved; set
 * by the variant. AutoLogger: an `invalidate change` on the session's topic, else the show's.
 */
let changeHint: ((c: RecordChange) => [Topic, BusMessage] | null) | null = null;

export function useChangeHint(fn: (c: RecordChange) => [Topic, BusMessage] | null): void {
  changeHint = fn;
}
