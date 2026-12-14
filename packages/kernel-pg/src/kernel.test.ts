// Kernel hooks against a fake host: no database, no variant. Proves a module can be built on
// the kernel with only what it registers.

import { describe, expect, it } from 'vitest';
import {
  type Actor,
  type ChangeRow,
  type Ctx,
  configureKernel,
  publish,
  registerChangeEntity,
  registerScopeKind,
  requireScope,
  revertChange,
  type ScopeCtx,
  scopeAccess,
  scopeTopic,
  subscribe,
} from './index.ts';

const actor = (id: string): Actor => ({
  user: { id, email: `${id}@x`, name: id, isSuperadmin: false, status: 'active' },
  via: 'web',
  clientName: null,
  tokenId: null,
  device: null,
});

// A fake host: courses readable by members, writable by their teacher.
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

const ctxOf = (id: string) => ({ actor: actor(id), db: {} }) as unknown as ScopeCtx;

describe('scopes', () => {
  it('answers access per actor and hides scopes they cannot read', async () => {
    expect(await scopeAccess(ctxOf('ann'), { kind: 'course', id: 'c1' })).toBe('write');
    expect(await scopeAccess(ctxOf('bob'), { kind: 'course', id: 'c1' })).toBe('read');
    expect(await scopeAccess(ctxOf('eve'), { kind: 'course', id: 'c1' })).toBeNull();
    const { info } = await requireScope(ctxOf('ann'), { kind: 'course', id: 'c1' }, 'write');
    expect(info.teamId).toBe('t1');
  });

  it('is not_found without read access (or when missing), forbidden below the level asked', async () => {
    const code = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: { code?: string; message: string }) => `${e.code}: ${e.message}`,
      );
    expect(await code(requireScope(ctxOf('eve'), { kind: 'course', id: 'c1' }, 'read'))).toBe(
      'not_found: Course not found.',
    );
    expect(await code(requireScope(ctxOf('ann'), { kind: 'course', id: 'zz' }, 'read'))).toBe(
      'not_found: Course not found.',
    );
    expect(await code(requireScope(ctxOf('bob'), { kind: 'course', id: 'c1' }, 'write'))).toBe(
      'forbidden: Only the teacher can change this course.',
    );
    await expect(scopeAccess(ctxOf('ann'), { kind: 'lecture', id: 'x' })).rejects.toThrow(
      'unknown scope kind lecture',
    );
  });
});

describe('change entities', () => {
  it('dispatches undo to the entity a module registered', async () => {
    const seen: string[] = [];
    registerChangeEntity<string[]>('note', {
      table: {} as never,
      async revert(_ctx, c, state) {
        state.push(c.entityId);
        return `undo-of-${c.id}`;
      },
    });
    const c = { id: 'chg1', entity: 'note', entityId: 'n1' } as ChangeRow;
    expect(await revertChange({} as Ctx, c, seen)).toBe('undo-of-chg1');
    expect(seen).toEqual(['n1']);
    await expect(revertChange({} as Ctx, { ...c, entity: 'nope' })).rejects.toThrow(
      'unregistered change entity nope',
    );
    expect(() => registerChangeEntity('note', { table: {} as never })).toThrow('duplicate');
  });
});

describe('bus', () => {
  it('delivers on scope topics and NOTIFYs other processes, slimming what is too big', async () => {
    const notified: string[] = [];
    configureKernel({
      db: {} as never,
      sqlClient: { notify: async (_ch: string, p: string) => void notified.push(p) } as never,
      opInputs: {},
      busSlimmer: (m) => (m.type === 'big' ? { type: 'small' } : null),
    });
    const got: unknown[] = [];
    const off = subscribe(scopeTopic('course', 'c1'), (m) => got.push(m));
    publish(scopeTopic('course', 'c1'), { type: 'hello' });
    publish(scopeTopic('course', 'c2'), { type: 'other' });
    publish(scopeTopic('course', 'c1'), { type: 'big', pad: 'x'.repeat(8000) } as never);
    off();
    expect(scopeTopic('course', 'c1')).toBe('scope:course:c1');
    expect(got).toEqual([{ type: 'hello' }, { type: 'big', pad: 'x'.repeat(8000) }]);
    expect(notified.map((p) => JSON.parse(p).m.type)).toEqual(['hello', 'other', 'small']);
  });
});
