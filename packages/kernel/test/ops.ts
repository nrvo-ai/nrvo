// Test-only ops and scope kind, registered once per isolate (the registries hold definitions, not
// data). Each TestObject is one "space": ops whose home is { kind: 'space', id } run only there.

import { asc, eq } from 'drizzle-orm';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import { type Bus, scopeTopic } from '../src/bus.ts';
import { registerChangeEntity, revertChange } from '../src/changes.ts';
import { AppError } from '../src/errors.ts';
import { homeOfId } from '../src/home.ts';
import {
  type Ctx,
  defineOp,
  type ObjectRef,
  type OpWatch,
  useInputAliases,
  useOpInputs,
} from '../src/op.ts';
import { changes } from '../src/schema.ts';
import { registerScopeKind, requireScope } from '../src/scopes.ts';

export const items = sqliteTable('items', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
});

export const ITEMS_DDL =
  'CREATE TABLE IF NOT EXISTS items (id text PRIMARY KEY, name text NOT NULL)';

const space = z.string().min(1);
export const inputs = {
  'items.add': z.object({
    space,
    id: z.string(),
    name: z.string(),
    /** Throw after writing, recording, publishing and queueing an after-commit task. */
    fail: z.boolean().optional(),
    /** Wait this long on a real timer inside `run` (after writing, before any throw). */
    waitMs: z.number().int().optional(),
    /** Queue a required after-commit task that fails (unavailable) after the commit. */
    requiredFails: z.boolean().optional(),
  }),
  'items.bulk': z.object({ space, count: z.number().int().min(1) }),
  'items.list': z.object({ space, compact: z.boolean().default(false) }),
  'items.rename': z.object({ space, id: z.string(), name: z.string() }),
  'items.wait': z.object({ space, after: z.number().int() }),
  'me.get': z.object({}),
  'me.note': z.object({ text: z.string() }),
  'items.internal': z.object({ space }),
  'items.internalAdd': z.object({ space, id: z.string() }),
  'bad.home': z.object({ space }),
  'items.edit': z.object({ space, id: z.string(), name: z.string() }),
  'items.remove': z.object({ space, id: z.string() }),
  'items.undo': z.object({ space, changeId: z.string() }),
  /** Homed by the scoped id itself, as a card or lead op is. */
  'items.byId': z.object({ itemId: z.string() }),
};
useOpInputs(inputs);
useInputAliases({ title: 'name' });

// Inputs are untyped here (no Register augmentation), so `home` reads the parsed input loosely.
const home = (i: unknown): ObjectRef => ({ kind: 'space', id: (i as { space: string }).space });

/** Calls of after-commit tasks, by item id (read by the tests). */
export const afterCommitRan: string[] = [];

defineOp({
  name: 'items.add',
  description: 'Add an item.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home,
  async run(ctx: Ctx, input: z.output<(typeof inputs)['items.add']>) {
    await ctx.db.insert(items).values({ id: input.id, name: input.name });
    await ctx.record({
      entity: 'item',
      entityId: input.id,
      kind: 'create',
      summary: `Added ${input.name}`,
      showId: null,
      teamId: input.space,
      after: { id: input.id, name: input.name },
    });
    ctx.publish(scopeTopic('space', input.space), { type: 'item.added' });
    ctx.afterCommit(async () => void afterCommitRan.push(input.id));
    if (input.requiredFails)
      ctx.afterCommit(
        async () => {
          throw new AppError('unavailable', 'The follow-up failed.');
        },
        { required: true },
      );
    // Real I/O between the writes and the throw: the rollback must not depend on the op being sync.
    if (input.waitMs) await new Promise((r) => setTimeout(r, input.waitMs));
    if (input.fail) {
      await new Promise((r) => setTimeout(r, 5));
      throw new Error('boom');
    }
    return { id: input.id };
  },
});

defineOp({
  name: 'items.bulk',
  description: 'Record many changes at once.',
  kind: 'write',
  surfaces: ['web'],
  home,
  async run(ctx: Ctx, input: z.output<(typeof inputs)['items.bulk']>) {
    const list = Array.from({ length: input.count }, (_, i) => ({
      entity: 'item',
      entityId: `i${i}`,
      kind: 'create' as const,
      summary: `Item ${i}`,
      showId: null,
      teamId: input.space,
    }));
    return { ids: await ctx.recordMany(list) };
  },
});

defineOp({
  name: 'items.list',
  description: 'List items.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  home,
  async run(ctx: Ctx, input: z.output<(typeof inputs)['items.list']>) {
    const rows = await ctx.db.select().from(items).orderBy(asc(items.id));
    return input.compact ? rows.map((r) => r.id) : rows;
  },
});

// Items are a scope kind: a member may read, an admin or owner may write.
registerScopeKind<{ id: string; name: string }>('item', {
  label: 'Item',
  async resolve(ctx, id) {
    const [row] = await ctx.db.select().from(items).where(eq(items.id, id));
    return row ? { teamId: 'space', parent: null, row } : null;
  },
  async access(ctx) {
    if (ctx.role === 'owner' || ctx.role === 'admin') return 'write';
    return ctx.role === 'member' ? 'read' : null;
  },
});

defineOp({
  name: 'items.rename',
  description: 'Rename an item.',
  kind: 'write',
  surfaces: ['web'],
  home,
  async run(ctx: Ctx, input: z.output<(typeof inputs)['items.rename']>) {
    await requireScope(ctx, { kind: 'item', id: input.id }, 'write');
    await ctx.db.update(items).set({ name: input.name }).where(eq(items.id, input.id));
    return { ok: true };
  },
});

// Long-poll: answers the item count once it is above `after`, waking on the space's topic.
defineOp({
  name: 'items.wait',
  description: 'Wait until there are more than `after` items.',
  kind: 'read',
  surfaces: ['web'],
  home,
  async run(ctx: Ctx) {
    return { count: (await ctx.db.select().from(items)).length };
  },
  watch(
    input: z.output<(typeof inputs)['items.wait']>,
    bus: Bus,
    signal?: AbortSignal,
  ): OpWatch<{ count: number }> {
    let wake: () => void = () => {};
    const woken = new Promise<void>((r) => {
      wake = r;
    });
    const off = bus.subscribe(scopeTopic('space', input.space), () => wake());
    signal?.addEventListener('abort', () => wake());
    return {
      wait: (result) => (result.count > input.after ? null : woken),
      cancel: off,
    };
  },
});

// An op whose home cannot be worked out from its input.
defineOp({
  name: 'bad.home',
  description: 'Its home throws.',
  kind: 'read',
  surfaces: ['web'],
  home: () => {
    throw new Error('no home');
  },
  async run() {
    return null;
  },
});

// The account object's op: no home.
defineOp({
  name: 'me.get',
  description: 'Who is calling.',
  kind: 'read',
  surfaces: ['web'],
  allowPending: true,
  async run(ctx: Ctx) {
    return { id: ctx.actor.user.id, role: ctx.role };
  },
});

// An account-object op (no home) that records a change.
defineOp({
  name: 'me.note',
  description: 'Record a note in the account object.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx: Ctx, input: unknown) {
    const { text } = input as { text: string };
    await ctx.record({
      entity: 'item',
      entityId: text,
      kind: 'create',
      summary: text,
      showId: null,
      teamId: 'acct',
    });
    return null;
  },
});

// Run only by server-side code (surface 'internal'), never by a client.
defineOp({
  name: 'items.internal',
  description: 'An internal op.',
  kind: 'read',
  surfaces: ['internal'],
  home,
  async run() {
    return { internal: true };
  },
});

defineOp({
  name: 'items.internalAdd',
  description: 'An internal op that writes (as the system).',
  kind: 'write',
  surfaces: ['internal'],
  home,
  async run(ctx: Ctx, input: z.output<(typeof inputs)['items.internalAdd']>) {
    await ctx.db.insert(items).values({ id: input.id, name: input.id });
    await ctx.record({
      entity: 'item',
      entityId: input.id,
      kind: 'create',
      summary: `Added ${input.id}`,
      showId: null,
      teamId: input.space,
    });
    return { id: input.id };
  },
});

registerChangeEntity('item', { table: items });

defineOp({
  name: 'items.edit',
  description: 'Rename an item, recording the change.',
  kind: 'write',
  surfaces: ['web'],
  home,
  async run(ctx: Ctx, input: z.output<(typeof inputs)['items.edit']>) {
    const [before] = await ctx.db.select().from(items).where(eq(items.id, input.id));
    await ctx.db.update(items).set({ name: input.name }).where(eq(items.id, input.id));
    await ctx.record({
      entity: 'item',
      entityId: input.id,
      kind: 'update',
      summary: `Renamed to ${input.name}`,
      showId: null,
      teamId: input.space,
      before,
      after: { ...before, name: input.name },
    });
    return { ok: true };
  },
});

defineOp({
  name: 'items.remove',
  description: 'Remove an item, recording the change.',
  kind: 'write',
  surfaces: ['web'],
  home,
  async run(ctx: Ctx, input: z.output<(typeof inputs)['items.remove']>) {
    const [before] = await ctx.db.select().from(items).where(eq(items.id, input.id));
    await ctx.db.delete(items).where(eq(items.id, input.id));
    await ctx.record({
      entity: 'item',
      entityId: input.id,
      kind: 'delete',
      summary: `Removed ${before?.name}`,
      showId: null,
      teamId: input.space,
      before,
    });
    return { ok: true };
  },
});

defineOp({
  name: 'items.undo',
  description: 'Undo one change.',
  kind: 'write',
  surfaces: ['web'],
  home,
  async run(ctx: Ctx, input: z.output<(typeof inputs)['items.undo']>) {
    const [c] = await ctx.db.select().from(changes).where(eq(changes.id, input.changeId));
    if (!c) throw new Error('no such change');
    return { revertId: await revertChange(ctx, c) };
  },
});

defineOp({
  name: 'items.byId',
  description: 'Read an item by its scoped id.',
  kind: 'read',
  surfaces: ['web'],
  home: (i: unknown) => homeOfId((i as { itemId: string }).itemId),
  async run(ctx: Ctx, input: z.output<(typeof inputs)['items.byId']>) {
    const [row] = await ctx.db.select().from(items).where(eq(items.id, input.itemId));
    return row ?? null;
  },
});
