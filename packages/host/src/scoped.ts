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
import { drainOutbox } from './outbox.ts';
import { type OpOutcome, objectName, outcome, type ScopedRpc } from './router.ts';

/** How long after a commit the alarm delivers outbox messages the object did not get to send. */
const OUTBOX_GUARD_MS = 30_000;

/** The storage key holding the object's ref. */
export const SELF_KEY = 'nrvo:self';

export abstract class ScopedObjectBase<E = unknown> extends DurableObject<E> implements ScopedRpc {
  /** This object's database (Drizzle over its SQLite storage). */
  readonly db: Db;
  readonly bus = new Bus();
  readonly queue = createOpQueue();
  #self: ObjectRef | null = null;
  /** Whether this object's set has the outbox table (outboxSchema.ts). */
  #hasOutbox = false;
  /** The delivery run in progress, and whether another must follow it. */
  #delivering: Promise<void> | null = null;
  #again = false;

  constructor(ctx: DurableObjectState, env: E) {
    super(ctx, env);
    this.db = drizzle(ctx.storage) as unknown as Db;
    void ctx.blockConcurrencyWhile(async () => {
      // After construction, so a subclass's migrate() can use its own fields.
      await Promise.resolve();
      await this.migrate();
      this.#hasOutbox =
        ctx.storage.sql
          .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'outbox'")
          .toArray().length > 0;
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

  /**
   * Send one outbox message (`enqueue`, outbox.ts) to the object it is for, e.g. an RPC to the
   * app's account object. Must be idempotent: a message can arrive again after a delivery whose
   * answer was lost. A throw is retried later. The default refuses: an app that enqueues
   * overrides it.
   */
  protected deliver(kind: string, _payload: unknown): Promise<void> {
    return Promise.reject(new Error(`no delivery for outbox message ${kind}`));
  }

  /**
   * The storage an op runs in: its transaction also arms the alarm when the op leaves messages in
   * the outbox, in the same commit. Should the object die before delivering them, the alarm still
   * does. (The kernel uses only `transaction`.)
   */
  readonly #opStorage = {
    transaction: <T>(fn: (txn: DurableObjectTransaction) => Promise<T>): Promise<T> =>
      this.ctx.storage.transaction(async (txn) => {
        const out = await fn(txn);
        // Armed unless an alarm comes sooner anyway (an own deadline may be hours away).
        const guard = Date.now() + OUTBOX_GUARD_MS;
        const current = this.#hasOutbox ? await this.ctx.storage.getAlarm() : null;
        if (this.#hasOutbox && (current === null || current > guard)) {
          const waiting = this.ctx.storage.sql.exec('SELECT 1 FROM outbox LIMIT 1').toArray();
          if (waiting.length) await this.ctx.storage.setAlarm(guard);
        }
        return out;
      }),
  } as unknown as DurableObjectStorage;

  /**
   * The object's own next deadline (ms since the epoch) beside the outbox's, or null for none.
   * The base keeps the object's one alarm at the earlier of the two after every op and every
   * alarm, and runs `onAlarm` when it fires. Must be cheap: it runs after every op.
   */
  protected ownAlarmAt(): Promise<number | null> | number | null {
    return null;
  }

  /**
   * The object's own work when its alarm fires (for any reason: check what is due). A throw is
   * logged; the outbox is still delivered and the next deadline still armed.
   */
  protected onAlarm(): Promise<void> {
    return Promise.resolve();
  }

  /** The object's own work, then the outbox's due deliveries; arms the next deadline. */
  override async alarm(): Promise<void> {
    await this.onAlarm().catch((e) => console.error('alarm:', (e as Error).message));
    await this.#flushOutbox();
  }

  /** Set the alarm to the earlier of `outboxAt` and the object's own deadline (none: delete it). */
  async #arm(outboxAt: number | null): Promise<void> {
    const own = await this.ownAlarmAt();
    const at = outboxAt === null ? own : own === null ? outboxAt : Math.min(outboxAt, own);
    if (at === null) await this.ctx.storage.deleteAlarm();
    else if ((await this.ctx.storage.getAlarm()) !== at) await this.ctx.storage.setAlarm(at);
  }

  /** Deliver due outbox messages (one run at a time); set the alarm for what is left. */
  #flushOutbox(): Promise<void> {
    // Without an outbox the base owns no alarm: it only ever sets the object's own deadline.
    if (!this.#hasOutbox)
      return (async () => {
        if ((await this.ownAlarmAt()) !== null) await this.#arm(null);
      })();
    if (this.#delivering) {
      this.#again = true;
      return this.#delivering;
    }
    this.#delivering = (async () => {
      do {
        this.#again = false;
        const next = await drainOutbox(this.db, (kind, payload) => this.deliver(kind, payload));
        await this.#arm(next);
      } while (this.#again);
    })().finally(() => {
      this.#delivering = null;
    });
    return this.#delivering;
  }

  /** Run an op, then (committed) deliver what it put in the outbox; delivery never fails it. */
  async #afterOp<T>(run: () => Promise<T>): Promise<T> {
    const out = await run();
    // A delivery is running: it sends this op's messages too (#again) and the op answers now. A
    // call that waited for it could be part of it (an object it delivers to calling back), and
    // would wait for itself.
    if (this.#delivering) {
      this.#again = true;
      return out;
    }
    await this.#flushOutbox().catch((e) => console.error('outbox:', (e as Error).message));
    return out;
  }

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
      const env = { db, storage: this.#opStorage, bus, queue, self, role };
      return this.#afterOp(() => executeOp(env, name as OpName, input, actor, surface));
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
      const env = { db, storage: this.#opStorage, bus, queue, self, role: null };
      return this.#afterOp(() =>
        executeOp(env, name as OpName, input, systemActor(clientName), 'internal'),
      );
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
