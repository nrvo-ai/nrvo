// Undo: revertChange restores a row from its change's snapshots and records the undo.

import { env, runInDurableObject } from 'cloudflare:test';
import { asc, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { cancelsNewer, pickFields, revive } from '../src/changes.ts';
import type { Actor } from '../src/op.ts';
import { changes } from '../src/schema.ts';
import { items } from './ops.ts';
import type { TestObject } from './worker.ts';

const ann: Actor = {
  user: { id: 'ann', email: 'ann@x', name: 'ann', isSuperadmin: false, status: 'active' },
  via: 'web',
  clientName: null,
  tokenId: null,
  device: null,
};

let n = 0;
function space() {
  const id = `c${++n}-${Math.random().toString(36).slice(2)}`;
  const stub = env.TEST.get(env.TEST.idFromName(id));
  const self = { kind: 'space', id };
  const inObj = <R>(fn: (o: TestObject) => R | Promise<R>) => runInDurableObject(stub, fn);
  return {
    id,
    inObj,
    run: (name: string, input: Record<string, unknown>) =>
      inObj((o) => o.run(self, name, { space: id, ...input }, ann)),
    rows: () => inObj((o) => o.db.select().from(items).orderBy(asc(items.id))),
    changes: () =>
      inObj((o) =>
        o.db.select().from(changes).orderBy(asc(changes.at), asc(changes.seq), asc(sql`rowid`)),
      ),
  };
}

describe('revertChange', () => {
  it('undoes a create by removing the row, recording a delete in one group', async () => {
    const s = space();
    await s.run('items.add', { id: 'a', name: 'Apple' });
    const [create] = await s.changes();
    const { revertId } = (await s.run('items.undo', { changeId: create!.id })) as {
      revertId: string;
    };
    expect(await s.rows()).toEqual([]);
    const all = await s.changes();
    expect(all).toHaveLength(2);
    const [orig, undo] = all;
    expect(undo).toMatchObject({
      id: revertId,
      kind: 'delete',
      revertOf: create!.id,
      summary: 'Undid: Added Apple',
      op: 'items.undo',
      entityId: 'a',
      teamId: s.id,
    });
    expect(undo!.before).toEqual({ id: 'a', name: 'Apple' });
    expect(undo!.after).toBeNull();
    expect(undo!.groupId).not.toBe(orig!.groupId);
    expect(undo!.groupId).toMatch(/^grp_space\./);
    const marked = (await s.changes())[0]!;
    expect(marked.revertedAt).toBeInstanceOf(Date);
  });

  it('undoes an update by writing the before snapshot back', async () => {
    const s = space();
    await s.run('items.add', { id: 'a', name: 'Apple' });
    await s.run('items.edit', { id: 'a', name: 'Pear' });
    const edit = (await s.changes())[1]!;
    await s.run('items.undo', { changeId: edit.id });
    expect(await s.rows()).toEqual([{ id: 'a', name: 'Apple' }]);
    const undo = (await s.changes())[2]!;
    expect(undo).toMatchObject({ kind: 'update', revertOf: edit.id });
    expect(undo.before).toEqual({ id: 'a', name: 'Pear' });
    expect(undo.after).toEqual({ id: 'a', name: 'Apple' });
  });

  it('undoes a delete by inserting the row again, and undoing the undo redoes it', async () => {
    const s = space();
    await s.run('items.add', { id: 'a', name: 'Apple' });
    await s.run('items.remove', { id: 'a' });
    const del = (await s.changes())[1]!;
    const { revertId } = (await s.run('items.undo', { changeId: del.id })) as { revertId: string };
    expect(await s.rows()).toEqual([{ id: 'a', name: 'Apple' }]);
    expect((await s.changes())[2]).toMatchObject({ kind: 'create', revertOf: del.id });
    await s.run('items.undo', { changeId: revertId });
    expect(await s.rows()).toEqual([]);
    expect((await s.changes())[3]).toMatchObject({ kind: 'delete', revertOf: revertId });
  });

  it('refuses to undo a delete when the row exists again, leaving nothing behind', async () => {
    const s = space();
    await s.run('items.add', { id: 'a', name: 'Apple' });
    await s.run('items.remove', { id: 'a' });
    const del = (await s.changes())[1]!;
    await s.run('items.add', { id: 'a', name: 'Again' });
    await expect(s.run('items.undo', { changeId: del.id })).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(await s.rows()).toEqual([{ id: 'a', name: 'Again' }]);
    expect(await s.changes()).toHaveLength(3);
  });

  it('refuses to undo an update of a row that is gone', async () => {
    const s = space();
    await s.run('items.add', { id: 'a', name: 'Apple' });
    await s.run('items.edit', { id: 'a', name: 'Pear' });
    const edit = (await s.changes())[1]!;
    await s.run('items.remove', { id: 'a' });
    await expect(s.run('items.undo', { changeId: edit.id })).rejects.toMatchObject({
      code: 'conflict',
    });
  });
});

describe('revive and pickFields', () => {
  it('turns timestamp snapshots into Dates and keeps the rest', async () => {
    const { sqliteTable, text, integer } = await import('drizzle-orm/sqlite-core');
    const t = sqliteTable('t', {
      id: text('id').primaryKey(),
      at: integer('at', { mode: 'timestamp_ms' }),
      meta: text('meta', { mode: 'json' }),
    });
    const out = revive(t, {
      id: 'x',
      at: '2026-01-02T03:04:05.000Z',
      meta: { a: 1 },
      extra: 1,
    });
    expect(out).toEqual({ id: 'x', at: new Date('2026-01-02T03:04:05.000Z'), meta: { a: 1 } });
    expect(revive(t, { at: 5 })).toEqual({ at: new Date(5) });
  });

  it('picks fields', () => {
    expect(pickFields({ a: 1, b: 2 }, ['a'])).toEqual({ a: 1 });
    expect(pickFields({ a: 1 }, undefined)).toEqual({ a: 1 });
    expect(pickFields(undefined, ['a'])).toBeUndefined();
  });
});

describe('cancelsNewer', () => {
  it('matches an undo of a change newer than the bound, not a redo', async () => {
    const s = space();
    await s.run('items.add', { id: 'a', name: 'Apple' });
    const create = (await s.changes())[0]!;
    const { revertId } = (await s.run('items.undo', { changeId: create.id })) as {
      revertId: string;
    };
    await s.run('items.undo', { changeId: revertId });
    const all = await s.changes();
    const undo = all[1]!;
    const redo = all[2]!;
    const matching = (than: Date) =>
      s.inObj(async (o) =>
        (
          await o.db
            .select({ id: changes.id })
            .from(changes)
            .where(cancelsNewer(sql`${than.getTime()}`))
        ).map((r) => r.id),
      );
    // The undo's root (the create) is newer than the bound: an odd chain, so it cancels.
    expect(await matching(new Date(create.at.getTime() - 1))).toContain(undo.id);
    // The redo re-applies the root, so it does not.
    expect(await matching(new Date(create.at.getTime() - 1))).not.toContain(redo.id);
    // A bound after the root: nothing is newer than it.
    expect(await matching(new Date(create.at.getTime() + 1e6))).toEqual([]);
  });
});
