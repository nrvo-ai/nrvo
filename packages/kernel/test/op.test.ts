// The kernel's ops, change log, bus and scopes, run inside TestObject (a SQLite Durable Object).

import { env, runInDurableObject } from 'cloudflare:test';
import { asc, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { scopeTopic } from '../src/bus.ts';
import { homeOfId } from '../src/home.ts';
import {
  type Actor,
  createOpQueue,
  defineOp,
  getOp,
  listOps,
  type ObjectRef,
  type OpQueue,
  opServes,
  type Surface,
  systemActor,
  type TeamRole,
} from '../src/op.ts';
import { changes } from '../src/schema.ts';
import { registerScopeKind, requireScope, type ScopeCtx, scopeAccess } from '../src/scopes.ts';
import { afterCommitRan, items } from './ops.ts';
import type { TestObject } from './worker.ts';

const actor = (id: string, status: Actor['user']['status'] = 'active'): Actor => ({
  user: { id, email: `${id}@x`, name: id, isSuperadmin: false, status },
  via: 'web',
  clientName: null,
  tokenId: null,
  device: null,
});

let n = 0;
/** A fresh TestObject (a space) and a way to run ops and read its tables there. */
function space() {
  const id = `s${++n}-${Math.random().toString(36).slice(2)}`;
  const stub = env.TEST.get(env.TEST.idFromName(id));
  const self: ObjectRef = { kind: 'space', id };
  const inObj = <R>(fn: (o: TestObject) => R | Promise<R>) => runInDurableObject(stub, fn);
  return {
    id,
    self,
    inObj,
    run: (
      name: string,
      input: Record<string, unknown>,
      opts: {
        actor?: Actor;
        surface?: Surface;
        role?: TeamRole | null;
        self?: ObjectRef | null;
      } = {},
    ) =>
      inObj((o) =>
        o.run(opts.self === undefined ? self : opts.self, name, input, opts.actor ?? actor('ann'), {
          surface: opts.surface,
          role: opts.role,
        }),
      ),
    rows: () => inObj((o) => o.db.select().from(items).orderBy(asc(items.id))),
    changes: () =>
      inObj((o) =>
        o.db.select().from(changes).orderBy(asc(changes.at), asc(changes.seq), asc(sql`rowid`)),
      ),
  };
}

const err = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { code?: string; message: string }) => `${e.code}: ${e.message}`,
  );

describe('executeOp', () => {
  it('writes, records the change and returns the result', async () => {
    const s = space();
    expect(await s.run('items.add', { space: s.id, id: 'a', name: 'Apple' })).toEqual({ id: 'a' });
    expect(await s.rows()).toEqual([{ id: 'a', name: 'Apple' }]);
    const [c] = await s.changes();
    expect(c).toMatchObject({
      actorId: 'ann',
      via: 'web',
      op: 'items.add',
      entity: 'item',
      entityId: 'a',
      kind: 'create',
      summary: 'Added Apple',
      teamId: s.id,
      after: { id: 'a', name: 'Apple' },
      seq: 0,
    });
    // In a scoped object, change and group ids name it, so changes.revert can be routed home.
    expect(homeOfId(c!.id)).toEqual(s.self);
    expect(c!.id).toMatch(/^chg_space\./);
    expect(homeOfId(c!.groupId!)).toEqual(s.self);
    expect(c!.groupId).toMatch(/^grp_space\./);
    expect(c!.at).toBeInstanceOf(Date);
  });

  it('the account object (self null) records plain change and group ids', async () => {
    const s = space();
    expect(await s.run('me.note', { text: 'n' }, { self: null })).toBeNull();
    const [c] = await s.changes();
    expect(c!.id).toMatch(/^chg_[0-9a-z]+$/);
    expect(c!.groupId).toMatch(/^grp_[0-9a-z]+$/);
    expect(homeOfId(c!.id)).toBeNull();
  });

  it('failed op leaves nothing', async () => {
    const s = space();
    const got: unknown[] = [];
    await s.inObj((o) => void o.bus.subscribeAll((t, m) => got.push([t, m])));
    expect(await err(s.run('items.add', { space: s.id, id: 'f1', name: 'X', fail: true }))).toBe(
      'undefined: boom',
    );
    expect(await s.rows()).toEqual([]);
    expect(await s.changes()).toEqual([]);
    expect(got).toEqual([]);
    expect(afterCommitRan).not.toContain('f1');
    // The object still works afterwards, and a good op publishes and runs its task after commit.
    await s.run('items.add', { space: s.id, id: 'ok1', name: 'Y' });
    expect(got).toEqual([[scopeTopic('space', s.id), { type: 'item.added' }]]);
    expect(afterCommitRan).toContain('ok1');
    expect(await s.rows()).toEqual([{ id: 'ok1', name: 'Y' }]);
  });

  it('a required after-commit task that fails answers its error, the writes stay', async () => {
    const s = space();
    expect(
      await err(s.run('items.add', { space: s.id, id: 'r1', name: 'R', requiredFails: true })),
    ).toBe('unavailable: The follow-up failed.');
    expect(await s.rows()).toEqual([{ id: 'r1', name: 'R' }]);
    // The other after-commit tasks still ran.
    expect(afterCommitRan).toContain('r1');
  });

  it('runs one op transaction at a time per object', async () => {
    const s = space();
    const done: string[] = [];
    // A writes, waits on a real timer inside run (the input gate opens), then throws.
    const a = s.run('items.add', { space: s.id, id: 'a', name: 'A', fail: true, waitMs: 50 }).then(
      () => done.push('A ok'),
      () => done.push('A failed'),
    );
    await new Promise((r) => setTimeout(r, 10));
    // B is sent while A's transaction is open.
    const b = s.run('items.add', { space: s.id, id: 'b', name: 'B' }).then(() => done.push('B ok'));
    await Promise.all([a, b]);
    expect(done).toEqual(['A failed', 'B ok']);
    expect(await s.rows()).toEqual([{ id: 'b', name: 'B' }]);
    expect((await s.changes()).map((c) => c.entityId)).toEqual(['b']);
  });

  it('runs every op transaction through the object queue', async () => {
    const s = space();
    await s.inObj(async (o) => {
      const count = async () => (await o.db.select().from(items)).length;
      const inner = createOpQueue();
      const seen: string[] = [];
      const spy: OpQueue = {
        async run(task) {
          seen.push(`queued with ${await count()} items`);
          const result = await inner.run(task);
          seen.push(`done with ${await count()} items`);
          return result;
        },
      };
      const ann = actor('ann');
      // The write happens inside the queued task: none before it runs, one after.
      await o.run(s.self, 'items.add', { space: s.id, id: 'a', name: 'A' }, ann, { queue: spy });
      expect(seen).toEqual(['queued with 0 items', 'done with 1 items']);
      // A watched op that re-runs takes the queue again for its second transaction.
      seen.length = 0;
      const waiting = o.run(s.self, 'items.wait', { space: s.id, after: 1 }, ann, { queue: spy });
      // Add only once its first transaction has answered (count 1), so it waits and re-runs.
      while (seen.length < 2) await new Promise((r) => setTimeout(r, 1));
      await o.run(s.self, 'items.add', { space: s.id, id: 'b', name: 'B' }, ann);
      expect(await waiting).toEqual({ count: 2 });
      expect(seen).toEqual([
        'queued with 1 items',
        'done with 1 items',
        'queued with 2 items',
        'done with 2 items',
      ]);
    });
  });

  it('changes keep order within an op', async () => {
    const s = space();
    const { ids } = (await s.run('items.bulk', { space: s.id, count: 3 })) as { ids: string[] };
    const list = await s.changes();
    expect(list.map((c) => c.seq)).toEqual([0, 1, 2]);
    expect(list.map((c) => c.id)).toEqual(ids);
    expect(list.map((c) => c.entityId)).toEqual(['i0', 'i1', 'i2']);
    expect(new Set(list.map((c) => c.groupId)).size).toBe(1);
  });

  it('recordMany writes more rows than one statement may bind', async () => {
    const s = space();
    await s.run('items.bulk', { space: s.id, count: 23 });
    const list = await s.changes();
    expect(list.map((c) => c.seq)).toEqual(Array.from({ length: 23 }, (_, i) => i));
  });

  it('two objects do not share data', async () => {
    const a = space();
    const b = space();
    await a.run('items.add', { space: a.id, id: 'a1', name: 'A1' });
    await b.run('items.add', { space: b.id, id: 'b1', name: 'B1' });
    await a.run('items.add', { space: a.id, id: 'a2', name: 'A2' });
    expect((await a.rows()).map((r) => r.id)).toEqual(['a1', 'a2']);
    expect((await b.rows()).map((r) => r.id)).toEqual(['b1']);
    expect((await a.changes()).map((c) => c.entityId)).toEqual(['a1', 'a2']);
    expect((await b.changes()).map((c) => c.entityId)).toEqual(['b1']);
  });

  it('answers not_found when the op is homed elsewhere', async () => {
    const a = space();
    const b = space();
    // An op naming space b, sent to a.
    expect(await err(a.run('items.add', { space: b.id, id: 'x', name: 'X' }))).toBe(
      'not_found: Not found.',
    );
    // A space op sent to the account object (self null).
    expect(await err(a.run('items.list', { space: a.id }, { self: null }))).toBe(
      'not_found: Not found.',
    );
    // An op whose home throws on its input.
    expect(await err(a.run('bad.home', { space: a.id }))).toBe('not_found: Not found.');
    // An account op (no home) sent to a space.
    expect(await err(a.run('me.get', {}))).toBe('not_found: Not found.');
    expect(await a.run('me.get', {}, { self: null, role: null })).toEqual({
      id: 'ann',
      role: null,
    });
    expect(await a.rows()).toEqual([]);
  });

  it('an internal op runs only on the internal surface and is in no public listing', async () => {
    const s = space();
    for (const surface of ['web', 'mcp', 'companion'] as const) {
      expect(await err(s.run('items.internal', { space: s.id }, { surface }))).toBe(
        'not_found: Unknown op items.internal.',
      );
      expect(listOps(surface).map((o) => o.name)).not.toContain('items.internal');
      expect(opServes('items.internal', surface)).toBe(false);
    }
    expect(opServes('items.internal', 'internal')).toBe(true);
    expect(opServes('items.add', 'internal')).toBe(false);
    expect(opServes('nope', 'web')).toBe(false);
    expect(await s.run('items.internal', { space: s.id }, { surface: 'internal' })).toEqual({
      internal: true,
    });
  });

  it('the system actor runs internal ops only and is recorded with no actor id', async () => {
    const s = space();
    const system = systemActor('GitHub installation 42');
    for (const surface of ['web', 'mcp', 'companion'] as const)
      expect(
        await err(
          s.run('items.add', { space: s.id, id: 'x', name: 'X' }, { actor: system, surface }),
        ),
      ).toBe('not_found: Unknown op items.add.');
    expect(
      await s.run(
        'items.internalAdd',
        { space: s.id, id: 'a' },
        { actor: system, surface: 'internal' },
      ),
    ).toEqual({ id: 'a' });
    expect(await s.rows()).toEqual([{ id: 'a', name: 'a' }]);
    expect(await s.changes()).toMatchObject([
      {
        actorId: null,
        via: 'system',
        clientName: 'GitHub installation 42',
        op: 'items.internalAdd',
      },
    ]);
  });

  it('defineOp refuses an op that mixes internal with other surfaces', () => {
    expect(() =>
      defineOp({
        name: 'items.mixed' as never,
        description: 'x',
        kind: 'read',
        surfaces: ['internal', 'web'],
        async run() {
          return null as never;
        },
      }),
    ).toThrow(/internal/);
    expect(getOp('items.mixed')).toBeUndefined();
  });

  it('unknown op and wrong surface are not_found', async () => {
    const s = space();
    expect(await err(s.run('nope', {}))).toBe('not_found: Unknown op nope.');
    expect(await err(s.run('items.bulk', { space: s.id, count: 1 }, { surface: 'mcp' }))).toBe(
      'not_found: Unknown op items.bulk.',
    );
  });

  it('refuses disabled users, and pending users unless the op allows them', async () => {
    const s = space();
    expect(await err(s.run('items.list', { space: s.id }, { actor: actor('d', 'disabled') }))).toBe(
      'forbidden: This account is disabled.',
    );
    expect(await err(s.run('items.list', { space: s.id }, { actor: actor('p', 'pending') }))).toBe(
      'forbidden: This account is waiting for approval by an administrator.',
    );
    expect(await s.run('me.get', {}, { actor: actor('p', 'pending'), self: null })).toEqual({
      id: 'p',
      role: null,
    });
  });

  it('validates input', async () => {
    const s = space();
    const e = await s
      .run('items.add', { space: s.id, id: 'a', name: 5 })
      .catch((x: unknown) => x as { name: string; issues: { path: PropertyKey[] }[] });
    expect((e as { name: string }).name).toBe('ZodError');
    expect((e as { issues: { path: PropertyKey[] }[] }).issues[0]!.path).toEqual(['name']);
  });

  it('refuses NUL characters in any string or key', async () => {
    const s = space();
    const e = await s
      .run('items.add', { space: s.id, id: 'a', name: 'x\0y', 'k\0': 1 })
      .catch((x: unknown) => x as { code: string; issues: { path: string }[] });
    expect(e).toMatchObject({ code: 'bad_request' });
    expect((e as { issues: { path: string }[] }).issues.map((i) => i.path)).toEqual([
      'name',
      'k\0',
    ]);
    expect(await s.rows()).toEqual([]);
  });

  it('resolves input aliases, refusing both names at once', async () => {
    const s = space();
    await s.run('items.add', { space: s.id, id: 'a', title: 'Aliased' });
    expect(await s.rows()).toEqual([{ id: 'a', name: 'Aliased' }]);
    expect(await err(s.run('items.add', { space: s.id, id: 'b', title: 'T', name: 'N' }))).toBe(
      'bad_request: Pass title or name, not both: they are the same field.',
    );
  });

  it('refuses unknown fields on mcp, naming what the tool takes', async () => {
    const s = space();
    expect(
      await err(
        s.run('items.add', { space: s.id, id: 'a', name: 'A', colour: 1 }, { surface: 'mcp' }),
      ),
    ).toBe(
      'bad_request: items_add has no field colour; it takes space, id, name, fail, waitMs, requiredFails, title.',
    );
    // The web surface drops them silently (parsing strips unknown keys).
    await s.run('items.add', { space: s.id, id: 'a', name: 'A', colour: 1 });
    expect(await s.rows()).toEqual([{ id: 'a', name: 'A' }]);
  });

  it('defaults compact to true on mcp only', async () => {
    const s = space();
    await s.run('items.add', { space: s.id, id: 'a', name: 'A' });
    expect(await s.run('items.list', { space: s.id }, { surface: 'mcp' })).toEqual(['a']);
    expect(await s.run('items.list', { space: s.id }, { surface: 'mcp', role: null })).toEqual([
      'a',
    ]);
    expect(await s.run('items.list', { space: s.id, compact: false }, { surface: 'mcp' })).toEqual([
      { id: 'a', name: 'A' },
    ]);
    expect(await s.run('items.list', { space: s.id })).toEqual([{ id: 'a', name: 'A' }]);
  });

  it('long-polls until the answer may have changed', async () => {
    const s = space();
    const waiting = s.run('items.wait', { space: s.id, after: 0 });
    await s.run('items.add', { space: s.id, id: 'a', name: 'A' });
    expect(await waiting).toEqual({ count: 1 });
    // The wait's listener is gone once it answered.
    expect(await s.inObj((o) => o.bus.listenerCount())).toBe(0);
    // Already above `after`: answers at once.
    expect(await s.run('items.wait', { space: s.id, after: 0 })).toEqual({ count: 1 });
  });

  it('passes the caller role to scope checks', async () => {
    const s = space();
    await s.run('items.add', { space: s.id, id: 'a', name: 'A' });
    expect(
      await err(s.run('items.rename', { space: s.id, id: 'a', name: 'B' }, { role: null })),
    ).toBe('not_found: Item not found.');
    expect(
      await err(s.run('items.rename', { space: s.id, id: 'a', name: 'B' }, { role: 'member' })),
    ).toBe('forbidden: You do not have access to do this.');
    expect(
      await err(s.run('items.rename', { space: s.id, id: 'zz', name: 'B' }, { role: 'owner' })),
    ).toBe('not_found: Item not found.');
    await s.run('items.rename', { space: s.id, id: 'a', name: 'B' }, { role: 'admin' });
    expect(await s.rows()).toEqual([{ id: 'a', name: 'B' }]);
  });
});

// Scope kinds against a fake host: no database. Proves a module can be built on the kernel with
// only what it registers.
const courses = new Map([['c1', { team: 't1', teacher: 'ann', members: ['ann', 'bob'] }]]);
registerScopeKind<{ teacher: string; members: string[] }>('course', {
  label: 'Course',
  async resolve(_ctx, id) {
    const c = courses.get(id);
    return c ? { teamId: c.team, parent: { kind: 'team', id: c.team }, row: c } : null;
  },
  async access(ctx, { row }) {
    if (row.teacher === ctx.actor.user.id) return 'write';
    return row.members.includes(ctx.actor.user.id) ? 'read' : null;
  },
  denied: () => 'Only the teacher can change this course.',
});

const ctxOf = (id: string) => ({ actor: actor(id), db: {}, role: null }) as unknown as ScopeCtx;

describe('scopes', () => {
  it('answers access per actor and hides scopes they cannot read', async () => {
    expect(await scopeAccess(ctxOf('ann'), { kind: 'course', id: 'c1' })).toBe('write');
    expect(await scopeAccess(ctxOf('bob'), { kind: 'course', id: 'c1' })).toBe('read');
    expect(await scopeAccess(ctxOf('eve'), { kind: 'course', id: 'c1' })).toBeNull();
    const { info } = await requireScope(ctxOf('ann'), { kind: 'course', id: 'c1' }, 'write');
    expect(info.teamId).toBe('t1');
  });

  it('is not_found without read access (or when missing), forbidden below the level asked', async () => {
    expect(await err(requireScope(ctxOf('eve'), { kind: 'course', id: 'c1' }, 'read'))).toBe(
      'not_found: Course not found.',
    );
    expect(await err(requireScope(ctxOf('ann'), { kind: 'course', id: 'zz' }, 'read'))).toBe(
      'not_found: Course not found.',
    );
    expect(await err(requireScope(ctxOf('bob'), { kind: 'course', id: 'c1' }, 'write'))).toBe(
      'forbidden: Only the teacher can change this course.',
    );
    await expect(scopeAccess(ctxOf('ann'), { kind: 'lecture', id: 'x' })).rejects.toThrow(
      'unknown scope kind lecture',
    );
  });
});

describe('op queue', () => {
  it('runs one task at a time, in order, and goes on after a failure', async () => {
    const q = createOpQueue();
    const log: string[] = [];
    const task = (name: string, ms: number, fail = false) =>
      q.run(async () => {
        log.push(`${name} start`);
        await new Promise((r) => setTimeout(r, ms));
        log.push(`${name} end`);
        if (fail) throw new Error(name);
        return name;
      });
    const results = await Promise.allSettled([task('a', 30, true), task('b', 1), task('c', 1)]);
    expect(log).toEqual(['a start', 'a end', 'b start', 'b end', 'c start', 'c end']);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
  });
});

describe('bus', () => {
  it('delivers per topic and to subscribeAll, until unsubscribed', async () => {
    const s = space();
    await s.inObj((o) => {
      const got: unknown[] = [];
      const all: unknown[] = [];
      const off = o.bus.subscribe(scopeTopic('course', 'c1'), (m) => got.push(m));
      const offAll = o.bus.subscribeAll((t, m) => all.push([t, m.type]));
      o.bus.publish(scopeTopic('course', 'c1'), { type: 'hello' });
      o.bus.publish(scopeTopic('course', 'c2'), { type: 'other' });
      off();
      offAll();
      o.bus.publish(scopeTopic('course', 'c1'), { type: 'late' });
      expect(scopeTopic('course', 'c1')).toBe('scope:course:c1');
      expect(got).toEqual([{ type: 'hello' }]);
      expect(all).toEqual([
        ['scope:course:c1', 'hello'],
        ['scope:course:c2', 'other'],
      ]);
    });
  });
});
