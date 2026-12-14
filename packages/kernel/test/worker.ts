import { DurableObject } from 'cloudflare:workers';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { Bus } from '../src/bus.ts';
import {
  type Actor,
  createOpQueue,
  executeOp,
  type ObjectRef,
  type OpQueue,
  type Surface,
  type TeamRole,
} from '../src/op.ts';
import type { Db } from '../src/register.ts';
import migrations from './drizzle/migrations.js';
import { ITEMS_DDL } from './ops.ts';

/** One test "space": the kernel's ops run here against its own SQLite storage. */
export class TestObject extends DurableObject {
  readonly db: Db;
  readonly bus = new Bus();
  readonly queue = createOpQueue();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage);
    void ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(ITEMS_DDL);
      await migrate(this.db, migrations);
    });
  }

  /** Run op `name` here as `actor`; `self` is this object's ref (null: the account object). */
  run(
    self: ObjectRef | null,
    name: string,
    input: unknown,
    actor: Actor,
    opts: {
      surface?: Surface;
      role?: TeamRole | null;
      signal?: AbortSignal;
      /** Stands in for the object's queue (tests that watch the queue). */
      queue?: OpQueue;
    } = {},
  ): Promise<unknown> {
    const { db, bus } = this;
    const queue = opts.queue ?? this.queue;
    const env = { db, storage: this.ctx.storage, bus, queue, self, role: opts.role };
    return executeOp(env, name, input, actor, opts.surface ?? 'web', opts.signal);
  }
}

export default {
  fetch: () => new Response('ok'),
};
