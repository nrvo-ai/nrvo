// Reads for agents: market.entities / market.read / market.query (the service called in prepare,
// behind the desk's read access) and authored.list (the desk's own tables, no service call).

import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type AnalysisService,
  AnalysisServiceError,
  setAnalysisServiceForTests,
} from './analysis/client.ts';
import type { QueryResult, ReadResult } from './analysis/contract.ts';
import { notes } from './schema/desk.ts';
import {
  call,
  codeOf,
  errorOf,
  FIXTURE_IDS,
  fixtureAnalysis,
  inDesk,
  personalDesk,
  signUp,
} from './test/helpers.ts';

const ZIM = FIXTURE_IDS.ZIM!;

const provenance = { runId: 'r_7', baseRunId: 'r_3', snapshotSeq: 42 };

/** The fixture service, with read, query and entities recorded (and answered as `over` says). */
function stubService(over: Partial<AnalysisService> = {}) {
  const base = fixtureAnalysis();
  const spies = {
    read: vi.fn(
      async (): Promise<ReadResult> => ({ ...provenance, rows: [{ id: 'x' }], truncated: false }),
    ),
    query: vi.fn(
      async (): Promise<QueryResult> => ({
        ...provenance,
        columns: ['n'],
        rows: [[1]],
        truncated: false,
      }),
    ),
    entities: vi.fn(base.entities),
  };
  setAnalysisServiceForTests({ ...base, ...spies, ...over });
  return spies;
}

beforeEach(() => setAnalysisServiceForTests(fixtureAnalysis()));

describe('market reads', () => {
  it('market.read forwards asOf and returns run provenance', async () => {
    const spies = stubService();
    const me = await signUp('ann@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const out = await call(
      me,
      'market.read',
      { deskId, name: 'entity.attrs', params: { ids: [ZIM] }, asOf: '2026-03-01', limit: 10 },
      'mcp',
    );
    expect(spies.read).toHaveBeenCalledOnce();
    const [req] = spies.read.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(req).toMatchObject({
      name: 'entity.attrs',
      params: { ids: [ZIM] },
      asOf: '2026-03-01',
      limit: 10,
    });
    expect(req.mask ?? null).toBeNull();
    expect(out).toEqual({ ...provenance, rows: [{ id: 'x' }], truncated: false });
    // limit is bounded at 2000; an input has no mask at all.
    expect(
      await codeOf(call(me, 'market.read', { deskId, name: 'run.orphans', limit: 2001 }, 'mcp')),
    ).toBe('bad_request');
    expect(
      await codeOf(call(me, 'market.read', { deskId, name: 'run.orphans', mask: 'w1' }, 'mcp')),
    ).toBe('bad_request');
  });

  it('market.query refuses for a non-member with not_found', async () => {
    const spies = stubService();
    const owner = await signUp('owen@markets.test', 'mcp');
    const stranger = await signUp('sam@markets.test', 'mcp');
    const deskId = await personalDesk(owner);
    expect(await codeOf(call(stranger, 'market.query', { deskId, sql: 'select 1' }, 'mcp'))).toBe(
      'not_found',
    );
    expect(spies.query).not.toHaveBeenCalled();
    // A member gets the answer, with the limits in range.
    const out = await call(
      owner,
      'market.query',
      { deskId, sql: 'select 1', timeoutMs: 5000 },
      'mcp',
    );
    expect(out).toMatchObject({ ...provenance, columns: ['n'], rows: [[1]] });
    expect(spies.query).toHaveBeenCalledOnce();
    for (const bad of [{ limit: 2001 }, { timeoutMs: 30001 }, { mask: 'w1' }])
      expect(
        await codeOf(call(owner, 'market.query', { deskId, sql: 'select 1', ...bad }, 'mcp')),
      ).toBe('bad_request');
  });

  it('market.entities caps limit at 50', async () => {
    const spies = stubService();
    const me = await signUp('eve@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    expect(await codeOf(call(me, 'market.entities', { deskId, q: 'z', limit: 51 }, 'mcp'))).toBe(
      'bad_request',
    );
    expect(spies.entities).not.toHaveBeenCalled();
    const hits = await call(me, 'market.entities', { deskId, q: 'ZIM', limit: 50 }, 'mcp');
    expect(hits[0]).toMatchObject({ id: ZIM, ticker: 'ZIM' });
    expect(spies.entities).toHaveBeenCalledWith({ q: 'ZIM', limit: 50 });
    // ids pass through (aliases followed by the service); exactly one of q and ids.
    const byId = await call(
      me,
      'market.entities',
      { deskId, ids: [ZIM], asOf: '2026-01-02' },
      'mcp',
    );
    expect(byId.map((h: { id: string }) => h.id)).toEqual([ZIM]);
    expect(spies.entities).toHaveBeenLastCalledWith({ ids: [ZIM], asOf: '2026-01-02' });
    expect(await codeOf(call(me, 'market.entities', { deskId }, 'mcp'))).toBe('bad_request');
    expect(await codeOf(call(me, 'market.entities', { deskId, q: 'a', ids: [ZIM] }, 'mcp'))).toBe(
      'bad_request',
    );
  });

  it('service errors map to op errors', async () => {
    const me = await signUp('fay@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const inputs = {
      'market.entities': { deskId, q: 'ZIM' },
      'market.read': { deskId, name: 'run.orphans' },
      'market.query': { deskId, sql: 'select 1' },
    };
    for (const [permanent, code, message] of [
      [true, 'bad_request', 'Not one SELECT.'],
      [false, 'unavailable', 'The analysis service is unreachable.'],
    ] as const) {
      const fail = async (): Promise<never> => {
        throw new AnalysisServiceError('x', message, permanent);
      };
      setAnalysisServiceForTests({
        ...fixtureAnalysis(),
        entities: fail,
        read: fail,
        query: fail,
      });
      for (const [op, input] of Object.entries(inputs)) {
        const e = await errorOf(call(me, op, input, 'mcp'));
        expect(e.code, op).toBe(code);
        expect(e.message, op).toContain(message);
      }
    }
  });
});

describe('authored.list', () => {
  const note = (deskId: string, title: string) => ({
    deskId,
    kind: 'note',
    title,
    body: `body of ${title}`,
    refs: [],
  });

  it('authored.list pages notes', async () => {
    const me = await signUp('gus@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const made = [];
    for (const t of ['a', 'b', 'c', 'd', 'e'])
      made.push(await call(me, 'notes.upsert', note(deskId, t), 'mcp'));
    // Distinct update times: c is the newest, then a, e, d, b.
    const at = { c: 5, a: 4, e: 3, d: 2, b: 1 } as const;
    for (const n of made)
      await inDesk(deskId, (db) =>
        db
          .update(notes)
          .set({ updatedAt: new Date(1_800_000_000_000 + at[n.title as keyof typeof at] * 1000) })
          .where(eq(notes.id, n.id)),
      );
    const page1 = await call(me, 'authored.list', { deskId, kind: 'note', limit: 2 }, 'mcp');
    expect(page1.items.map((n: { title: string }) => n.title)).toEqual(['c', 'a']);
    expect(page1.items[0]).toMatchObject({ kind: 'note', body: 'body of c', deskId });
    expect(page1.nextCursor).toEqual(expect.any(String));
    const page2 = await call(
      me,
      'authored.list',
      { deskId, kind: 'note', limit: 2, cursor: page1.nextCursor },
      'mcp',
    );
    expect(page2.items.map((n: { title: string }) => n.title)).toEqual(['e', 'd']);
    const page3 = await call(
      me,
      'authored.list',
      { deskId, kind: 'note', limit: 2, cursor: page2.nextCursor },
      'mcp',
    );
    expect(page3.items.map((n: { title: string }) => n.title)).toEqual(['b']);
    expect(page3.nextCursor).toBeNull();
    expect(
      await codeOf(call(me, 'authored.list', { deskId, kind: 'note', cursor: 'junk' }, 'mcp')),
    ).toBe('bad_request');
    expect(
      await codeOf(call(me, 'authored.list', { deskId, kind: 'note', limit: 201 }, 'mcp')),
    ).toBe('bad_request');
    // Not a member: not_found.
    const stranger = await signUp('hal@markets.test', 'mcp');
    expect(await codeOf(call(stranger, 'authored.list', { deskId, kind: 'note' }, 'mcp'))).toBe(
      'not_found',
    );
  });

  it('authored.list pages through rows sharing one updatedAt', async () => {
    const me = await signUp('jon@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    for (const t of ['a', 'b', 'c', 'd', 'e'])
      await call(me, 'notes.upsert', note(deskId, t), 'mcp');
    await inDesk(deskId, (db) => db.update(notes).set({ updatedAt: new Date(1_800_000_000_000) }));
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const page = await call(
        me,
        'authored.list',
        { deskId, kind: 'note', limit: 2, cursor },
        'mcp',
      );
      seen.push(...page.items.map((n: { id: string }) => n.id));
      cursor = page.nextCursor ?? undefined;
      if (!cursor) break;
    }
    const all = await inDesk(deskId, (db) => db.select({ id: notes.id }).from(notes));
    expect(seen).toHaveLength(5);
    expect(seen).toEqual(
      all
        .map((n) => n.id)
        .sort()
        .reverse(),
    );
  });

  it('authored.list refuses a cursor of another kind or label', async () => {
    const me = await signUp('kim@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    for (const t of ['a', 'b']) await call(me, 'notes.upsert', note(deskId, t), 'mcp');
    const { nextCursor } = await call(
      me,
      'authored.list',
      { deskId, kind: 'note', limit: 1 },
      'mcp',
    );
    expect(nextCursor).toBeTruthy();
    expect(
      await codeOf(call(me, 'authored.list', { deskId, kind: 'label', cursor: nextCursor }, 'mcp')),
    ).toBe('bad_request');
    expect(
      await codeOf(
        call(
          me,
          'authored.list',
          { deskId, kind: 'membership', labelId: 'x', cursor: nextCursor },
          'mcp',
        ),
      ),
    ).toBe('bad_request');
  });

  it('authored.list filters memberships by label', async () => {
    const me = await signUp('ivy@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const label = (name: string) =>
      call(
        me,
        'labels.upsert',
        { deskId, name, description: '', level: 0, specialist: 'shipping', evidence: [] },
        'mcp',
      );
    const [ships, retail] = [await label('Ships'), await label('Retail')];
    const add = (labelId: string, memberId: string) =>
      call(me, 'labels.addMember', { deskId, labelId, memberKind: 'asset', memberId }, 'mcp');
    const m1 = await add(ships.id, ZIM);
    await add(retail.id, FIXTURE_IDS.WMT!);
    const all = await call(me, 'authored.list', { deskId, kind: 'membership' }, 'mcp');
    expect(all.items).toHaveLength(2);
    const only = await call(
      me,
      'authored.list',
      { deskId, kind: 'membership', labelId: ships.id },
      'mcp',
    );
    expect(only.items.map((m: { id: string }) => m.id)).toEqual([m1.id]);
    expect(only.items[0]).toMatchObject({ labelId: ships.id, memberKind: 'asset', memberId: ZIM });
    const labelsOut = await call(me, 'authored.list', { deskId, kind: 'label' }, 'mcp');
    expect(labelsOut.items.map((l: { name: string }) => l.name).sort()).toEqual([
      'Retail',
      'Ships',
    ]);
    expect(
      await codeOf(call(me, 'authored.list', { deskId, kind: 'label', labelId: ships.id }, 'mcp')),
    ).toBe('bad_request');
    expect((await call(me, 'authored.list', { deskId, kind: 'exposure' }, 'mcp')).items).toEqual(
      [],
    );
  });
});
