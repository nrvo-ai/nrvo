// A scoped object: one Durable Object per scope (Factory: one per team) holding that scope's
// tables, its change log and its bus. The router calls `runOp` with the object's ref after
// reading the caller's role in the account object.
//
// Naming rule: the object for ref `{ kind, id }` is `ns.idFromName(\`${kind}:${id}\`)`
// (objectName). The object learns its ref from the first call and keeps it in storage; a call
// with any other ref (or one that does not match `ctx.id.name`, when the runtime gives it) is
// not_found, so a hand-edited id can never reach another scope's data.

import { DurableObject } from 'cloudflare:workers';
import {
  type Actor,
  AppError,
  Bus,
  createOpQueue,
  type Db,
  executeOp,
  type ObjectRef,
  type OpName,
  type Surface,
  systemActor,
  type TeamRole,
} from '@nrvo/kernel';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { type OpOutcome, objectName, outcome, type ScopedRpc } from './router.ts';

/** The storage key holding the object's ref. */
export const SELF_KEY = 'nrvo:self';

export abstract class ScopedObjectBase<E = unknown> extends DurableObject<E> implements ScopedRpc {
  /** This object's database (Drizzle over its SQLite storage). */
  readonly db: Db;
  readonly bus = new Bus();
  readonly queue = createOpQueue();
  #self: ObjectRef | null = null;

  constructor(ctx: DurableObjectState, env: E) {
    super(ctx, env);
    this.db = drizzle(ctx.storage) as unknown as Db;
    void ctx.blockConcurrencyWhile(async () => {
      // After construction, so a subclass's migrate() can use its own fields.
      await Promise.resolve();
      await this.migrate();
      this.#self = (await ctx.storage.get<ObjectRef>(SELF_KEY)) ?? null;
    });
  }

  /**
   * Create every table of this object: the kernel's `changes` (packages/kernel/src/schema.ts,
   * which the app's Drizzle config for this object includes) and the app's own, by running the
   * app's migration set (`migrateWithBaseline` for an app whose objects predate generated
   * migrations, else drizzle's durable-sqlite `migrate`). Runs before any request reaches the
   * object; a throw fails the object's start.
   */
  abstract migrate(): void | Promise<void>;

  /** This object's ref, once a call has named it (null before the first call). */
  get self(): ObjectRef | null {
    return this.#self;
  }

  /** Run op `name` here as `actor`, whose role in this object's team the router read. */
  runOp(
    self: ObjectRef,
    name: string,
    input: unknown,
    actor: Actor,
    role: TeamRole,
    surface: Surface,
  ): Promise<OpOutcome> {
    return outcome(async () => {
      await this.#claim(self);
      const { db, bus, queue } = this;
      const env = { db, storage: this.ctx.storage, bus, queue, self, role };
      return executeOp(env, name as OpName, input, actor, surface);
    });
  }

  /**
   * Run internal op `name` here as the system (systemActor, attributed to `clientName`): work no
   * person asked for, started by server-side code (e.g. a Workflow applying a webhook). There is
   * no caller, so no role: the op must not need one. Any op that is not internal is not_found.
   */
  runSystemOp(
    self: ObjectRef,
    name: string,
    input: unknown,
    clientName: string,
  ): Promise<OpOutcome> {
    return outcome(async () => {
      await this.#claim(self);
      const { db, bus, queue } = this;
      const env = { db, storage: this.ctx.storage, bus, queue, self, role: null };
      return executeOp(env, name as OpName, input, systemActor(clientName), 'internal');
    });
  }

  /** Accept `ref` as this object's own: stored on first call, compared on every later one. */
  async #claim(ref: ObjectRef): Promise<void> {
    const named = (this.ctx.id as { name?: string }).name;
    if (named !== undefined && named !== objectName(ref))
      throw new AppError('not_found', 'Not found.');
    if (this.#self) {
      if (this.#self.kind !== ref.kind || this.#self.id !== ref.id)
        throw new AppError('not_found', 'Not found.');
      return;
    }
    this.#self = { kind: ref.kind, id: ref.id };
    await this.ctx.storage.put(SELF_KEY, this.#self);
  }
}
