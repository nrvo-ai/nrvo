// Authored data on a desk: exposures checked against the analysis service (a fake over the
// contract fixtures' entities), notes, undo, and access.

import { changes } from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AnalysisServiceError, setAnalysisServiceForTests } from './analysis/client.ts';
import { exposures, labels, memberships, notes } from './schema/desk.ts';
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
const WMT = FIXTURE_IDS.WMT!;
const PPI = FIXTURE_IDS['Freight PPI']!;
const META = FIXTURE_IDS.FB!;

const exposure = (deskId: string, over: Record<string, unknown> = {}) => ({
  deskId,
  fromId: PPI,
  toId: ZIM,
  kind: 'input_cost',
  effect: 'negative',
  strength: 0.7,
  citationDate: '2026-11-30',
  citations: [
    { accession: '0001654954-26-001234', section: 'Item 1A', quote: 'Freight rates drive costs.' },
  ],
  ...over,
});

beforeEach(() => setAnalysisServiceForTests(fixtureAnalysis()));

describe('exposures', () => {
  it('exposures.upsert writes and changes.revert undoes it', async () => {
    const me = await signUp('ann@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const made = await call(
      me,
      'exposures.upsert',
      exposure(deskId, { fromId: ZIM, toId: WMT }),
      'mcp',
    );
    expect(made).toMatchObject({
      deskId,
      fromId: ZIM,
      toId: WMT,
      kind: 'input_cost',
      strength: 0.7,
    });
    expect(await inDesk(deskId, (db) => db.select().from(exposures))).toHaveLength(1);

    const [change] = await call(me, 'changes.list', { deskId }, 'mcp');
    expect(change).toMatchObject({
      entity: 'exposure',
      entityId: made.id,
      kind: 'create',
      summary: 'Exposure ZIM → WMT (input_cost)',
      revertedAt: null,
    });

    await call(me, 'changes.revert', { changeId: change.id }, 'mcp');
    expect(await inDesk(deskId, (db) => db.select().from(exposures))).toEqual([]);
    const [undo, original] = await call(me, 'changes.list', { deskId }, 'mcp');
    expect(undo.summary).toBe('Undid: Exposure ZIM → WMT (input_cost)');
    expect(original.revertedAt).not.toBeNull();
  });

  it('exposures.upsert refuses a ticker and suggests ids', async () => {
    const me = await signUp('bob@markets.test');
    const deskId = await personalDesk(me);
    const e = await errorOf(call(me, 'exposures.upsert', exposure(deskId, { fromId: 'ZIM' })));
    expect(e.code).toBe('bad_request');
    expect(e.message).toContain('Unknown entity id ZIM');
    expect(e.message).toContain(`${ZIM} (ZIM, ZIM Integrated Shipping Services)`);
    expect(await inDesk(deskId, (db) => db.select().from(exposures))).toEqual([]);
  });

  it('exposures.upsert stores the live id of a merged entity, and updates in place', async () => {
    setAnalysisServiceForTests(fixtureAnalysis({ e_oldzimid0000000: ZIM }));
    const me = await signUp('cat@markets.test');
    const deskId = await personalDesk(me);
    const made = await call(
      me,
      'exposures.upsert',
      exposure(deskId, { toId: 'e_oldzimid0000000' }),
    );
    expect(made.toId).toBe(ZIM);
    const updated = await call(
      me,
      'exposures.upsert',
      exposure(deskId, { id: made.id, strength: 0.2, effect: 'positive' }),
    );
    expect(updated).toMatchObject({ id: made.id, strength: 0.2, effect: 'positive' });
    const [change] = await call(me, 'changes.list', { deskId });
    expect(change.summary).toBe('Updated exposure Freight PPI → ZIM (input_cost)');
    await call(me, 'changes.revert', { changeId: change.id });
    const [row] = await inDesk(deskId, (db) => db.select().from(exposures));
    expect(row).toMatchObject({ strength: 0.7, effect: 'negative' });
  });

  it('exposures.upsert writes nothing while the service is unreachable', async () => {
    setAnalysisServiceForTests({
      ...fixtureAnalysis(),
      entities: async () => {
        throw new AnalysisServiceError('unreachable', 'connection refused', false);
      },
    });
    const me = await signUp('dan@markets.test');
    const deskId = await personalDesk(me);
    expect(await codeOf(call(me, 'exposures.upsert', exposure(deskId)))).toBe('unavailable');
    expect(await inDesk(deskId, (db) => db.select().from(changes))).toEqual([]);
  });

  it('an impossible citationDate is bad_request', async () => {
    const me = await signUp('ida@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    for (const citationDate of ['2026-13-45', '2026-02-30'])
      expect(
        await codeOf(call(me, 'exposures.upsert', exposure(deskId, { citationDate }), 'mcp')),
      ).toBe('bad_request');
  });

  it('a bug in checking entity ids is not reported as the service unavailable', async () => {
    // The object logs the unexpected error (toRpcError); keep the test output clean.
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    setAnalysisServiceForTests({
      ...fixtureAnalysis(),
      entities: async () => {
        throw new TypeError('a bug');
      },
    });
    const me = await signUp('jay@markets.test');
    const deskId = await personalDesk(me);
    expect(await codeOf(call(me, 'exposures.upsert', exposure(deskId)))).toBe('internal');
    expect(String(logged.mock.calls[0]?.[0])).toContain('a bug');
    logged.mockRestore();
  });

  it('exposures.delete with undo, and changes.revertGroup', async () => {
    const me = await signUp('eve@markets.test');
    const deskId = await personalDesk(me);
    const made = await call(me, 'exposures.upsert', exposure(deskId));
    await call(me, 'exposures.delete', { deskId, id: made.id });
    const [deleted] = await call(me, 'changes.list', { deskId });
    expect(deleted.summary).toBe('Deleted exposure Freight PPI → ZIM (input_cost)');
    const undone = await call(me, 'changes.revertGroup', { groupId: deleted.groupId });
    expect(undone.reverted).toBe(1);
    const [row] = await inDesk(deskId, (db) => db.select().from(exposures));
    expect(row?.id).toBe(made.id);
    expect(await codeOf(call(me, 'changes.revertGroup', { groupId: deleted.groupId }))).toBe(
      'conflict',
    );
  });
});

const label = (
  deskId: string,
  name: string,
  level: number,
  over: Record<string, unknown> = {},
) => ({
  deskId,
  name,
  description: '',
  level,
  specialist: 'shipping',
  evidence: [],
  ...over,
});

const members = (deskId: string) => inDesk(deskId, (db) => db.select().from(memberships));
const changeCount = (deskId: string) =>
  inDesk(deskId, (db) => db.select().from(changes)).then((r) => r.length);

describe('labels', () => {
  it('labels.upsert creates, updates and labels.delete removes, each undoable', async () => {
    const me = await signUp('lia@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const made = await call(me, 'labels.upsert', label(deskId, 'Shipping exposed', 1), 'mcp');
    expect(made).toMatchObject({ deskId, name: 'Shipping exposed', level: 1, weighting: 'equal' });
    await call(
      me,
      'labels.upsert',
      label(deskId, 'Shipping exposed', 1, { id: made.id, description: 'Carriers' }),
      'mcp',
    );
    await call(me, 'labels.delete', { deskId, id: made.id }, 'mcp');
    const [del, upd, add] = await call(me, 'changes.list', { deskId }, 'mcp');
    expect([del.summary, upd.summary, add.summary]).toEqual([
      'Deleted label Shipping exposed (level 1)',
      'Updated label Shipping exposed (level 1)',
      'Label Shipping exposed (level 1)',
    ]);
    expect(add.entity).toBe('label');
    await call(me, 'changes.revert', { changeId: del.id }, 'mcp');
    const [row] = await inDesk(deskId, (db) => db.select().from(labels));
    expect(row).toMatchObject({ id: made.id, description: 'Carriers' });
  });

  it('labels.upsert refuses a level that breaks an existing membership', async () => {
    const me = await signUp('lou@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const parent = await call(me, 'labels.upsert', label(deskId, 'Transport', 2), 'mcp');
    const child = await call(me, 'labels.upsert', label(deskId, 'Shipping', 1), 'mcp');
    const m = await call(
      me,
      'labels.addMember',
      { deskId, labelId: parent.id, memberKind: 'label', memberId: child.id },
      'mcp',
    );
    const before = await changeCount(deskId);
    for (const [id, name, level, who] of [
      [parent.id, 'Transport', 1, 'Shipping'],
      [child.id, 'Shipping', 2, 'Transport'],
    ] as const) {
      const e = await errorOf(call(me, 'labels.upsert', label(deskId, name, level, { id }), 'mcp'));
      expect(e.code).toBe('bad_request');
      expect(e.message).toContain(`membership ${m.id}`);
      expect(e.message).toContain(who);
    }
    expect(await changeCount(deskId)).toBe(before);
    const rows = await inDesk(deskId, (db) => db.select().from(labels));
    expect(rows.map((r) => r.level).sort()).toEqual([1, 2]);
    // A level that keeps the rule is fine.
    await call(me, 'labels.upsert', label(deskId, 'Shipping', 0, { id: child.id }), 'mcp');
  });

  it('labels.addMember refuses a cycle', async () => {
    const me = await signUp('max@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const [a, b, c] = [
      await call(me, 'labels.upsert', label(deskId, 'A', 3), 'mcp'),
      await call(me, 'labels.upsert', label(deskId, 'B', 2), 'mcp'),
      await call(me, 'labels.upsert', label(deskId, 'C', 1), 'mcp'),
    ];
    const add = (labelId: string, memberId: string) =>
      call(me, 'labels.addMember', { deskId, labelId, memberKind: 'label', memberId }, 'mcp');
    await add(a.id, b.id);
    await add(b.id, c.id);
    const before = await changeCount(deskId);
    // B ⊃ A directly, and C ⊃ A through the chain A ⊃ B ⊃ C.
    for (const [parent, child] of [
      [b, a],
      [c, a],
    ] as const) {
      const e = await errorOf(add(parent.id, child.id));
      expect(e.code).toBe('bad_request');
      expect(e.message).toBe(
        `Adding ${child.name} to ${parent.name} would make a cycle: ${parent.name} is already inside ${child.name}.`,
      );
    }
    expect(await members(deskId)).toHaveLength(2);
    expect(await changeCount(deskId)).toBe(before);
    // An ended membership still counts: history stays acyclic.
    const [ab] = (await members(deskId)).filter((m) => m.labelId === a.id);
    await call(
      me,
      'labels.endMember',
      { deskId, membershipId: ab!.id, until: '2026-06-30' },
      'mcp',
    );
    expect((await errorOf(add(b.id, a.id))).message).toContain('would make a cycle');
  });

  it('labels.addMember refuses a child label of the same or higher level', async () => {
    const me = await signUp('nia@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const parent = await call(me, 'labels.upsert', label(deskId, 'Parent', 1), 'mcp');
    const same = await call(me, 'labels.upsert', label(deskId, 'Same', 1), 'mcp');
    const higher = await call(me, 'labels.upsert', label(deskId, 'Higher', 2), 'mcp');
    for (const child of [parent, same, higher]) {
      const e = await errorOf(
        call(
          me,
          'labels.addMember',
          { deskId, labelId: parent.id, memberKind: 'label', memberId: child.id },
          'mcp',
        ),
      );
      expect(e.code).toBe('bad_request');
      expect(e.message).toBe(
        `A label holds only labels of a lower level: ${child.name} is level ${child.level}, ${parent.name} is level 1.`,
      );
    }
    const unknown = await errorOf(
      call(
        me,
        'labels.addMember',
        { deskId, labelId: parent.id, memberKind: 'label', memberId: 'lbl_nope' },
        'mcp',
      ),
    );
    expect(unknown).toEqual({
      code: 'bad_request',
      message: 'Unknown label id lbl_nope on this desk (ids come from labels_upsert).',
    });
    expect(await members(deskId)).toEqual([]);
  });

  it('labels.addMember checks an asset with the service and refuses duplicates', async () => {
    const me = await signUp('ora@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const lbl = await call(me, 'labels.upsert', label(deskId, 'Container shippers', 0), 'mcp');
    const add = (memberId: string, over: Record<string, unknown> = {}) =>
      call(
        me,
        'labels.addMember',
        { deskId, labelId: lbl.id, memberKind: 'asset', memberId, ...over },
        'mcp',
      );
    const ticker = await errorOf(add('ZIM'));
    expect(ticker.code).toBe('bad_request');
    expect(ticker.message).toContain('Unknown entity id ZIM');
    expect(ticker.message).toContain(ZIM);
    expect(await members(deskId)).toEqual([]);

    const made = await add(ZIM, { since: '2026-01-01' });
    expect(made).toMatchObject({
      labelId: lbl.id,
      memberKind: 'asset',
      memberId: ZIM,
      since: '2026-01-01',
      until: null,
    });
    const [change] = await call(me, 'changes.list', { deskId }, 'mcp');
    expect(change).toMatchObject({
      entity: 'membership',
      summary: 'Membership ZIM in Container shippers',
    });

    const dupe = `Already a member of this label (membership ${made.id}); use labels.endMember / a new label instead`;
    expect(await errorOf(add(ZIM))).toEqual({ code: 'conflict', message: dupe });
    // Also once ended.
    await call(
      me,
      'labels.endMember',
      { deskId, membershipId: made.id, until: '2026-03-01' },
      'mcp',
    );
    expect(await errorOf(add(ZIM))).toEqual({ code: 'conflict', message: dupe });
    expect(await members(deskId)).toHaveLength(1);
  });

  it('labels.addMember names a label member by its name', async () => {
    const me = await signUp('pat@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const parent = await call(me, 'labels.upsert', label(deskId, 'Transport', 2), 'mcp');
    const child = await call(me, 'labels.upsert', label(deskId, 'Shipping', 1), 'mcp');
    await call(
      me,
      'labels.addMember',
      { deskId, labelId: parent.id, memberKind: 'label', memberId: child.id },
      'mcp',
    );
    const [change] = await call(me, 'changes.list', { deskId }, 'mcp');
    expect(change.summary).toBe('Membership Shipping in Transport');
  });

  it('labels.endMember keeps the row and sets until', async () => {
    const me = await signUp('quin@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const lbl = await call(me, 'labels.upsert', label(deskId, 'Container shippers', 0), 'mcp');
    const made = await call(
      me,
      'labels.addMember',
      { deskId, labelId: lbl.id, memberKind: 'asset', memberId: ZIM, since: '2026-02-01' },
      'mcp',
    );
    const end = (until: string) =>
      call(me, 'labels.endMember', { deskId, membershipId: made.id, until }, 'mcp');
    const before = await changeCount(deskId);
    const early = await errorOf(end('2026-01-31'));
    expect(early).toEqual({
      code: 'bad_request',
      message: 'until 2026-01-31 is before since 2026-02-01.',
    });
    expect(await changeCount(deskId)).toBe(before);
    expect((await members(deskId))[0]!.until).toBeNull();

    const ended = await end('2026-02-01');
    expect(ended).toMatchObject({ id: made.id, since: '2026-02-01', until: '2026-02-01' });
    const rows = await members(deskId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: made.id, until: '2026-02-01' });
    const [change] = await call(me, 'changes.list', { deskId }, 'mcp');
    expect(change).toMatchObject({
      kind: 'update',
      summary: 'Ended membership ZIM in Container shippers (until 2026-02-01)',
    });

    expect(await errorOf(end('2026-05-01'))).toEqual({
      code: 'conflict',
      message: 'This membership already ended on 2026-02-01.',
    });
    expect((await members(deskId))[0]!.until).toBe('2026-02-01');
    await call(me, 'changes.revert', { changeId: change.id }, 'mcp');
    expect((await members(deskId))[0]!.until).toBeNull();
  });

  it('labels.removeMember deletes', async () => {
    const me = await signUp('rae@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const lbl = await call(me, 'labels.upsert', label(deskId, 'Container shippers', 0), 'mcp');
    const made = await call(
      me,
      'labels.addMember',
      { deskId, labelId: lbl.id, memberKind: 'asset', memberId: ZIM },
      'mcp',
    );
    expect(await call(me, 'labels.removeMember', { deskId, membershipId: made.id }, 'mcp')).toEqual(
      {
        id: made.id,
        deleted: true,
      },
    );
    expect(await members(deskId)).toEqual([]);
    const [change] = await call(me, 'changes.list', { deskId }, 'mcp');
    expect(change).toMatchObject({
      kind: 'delete',
      summary: 'Removed membership ZIM from Container shippers',
    });
    await call(me, 'changes.revert', { changeId: change.id }, 'mcp');
    expect((await members(deskId))[0]!.id).toBe(made.id);
    expect(
      await codeOf(call(me, 'labels.removeMember', { deskId, membershipId: 'mem_none' }, 'mcp')),
    ).toBe('not_found');
  });

  it('labels.delete is refused while the label has members or is a member', async () => {
    const me = await signUp('sam@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const parent = await call(me, 'labels.upsert', label(deskId, 'Transport', 1), 'mcp');
    const child = await call(me, 'labels.upsert', label(deskId, 'Shipping', 0), 'mcp');
    const asset = await call(
      me,
      'labels.addMember',
      { deskId, labelId: child.id, memberKind: 'asset', memberId: ZIM },
      'mcp',
    );
    const edge = await call(
      me,
      'labels.addMember',
      { deskId, labelId: parent.id, memberKind: 'label', memberId: child.id },
      'mcp',
    );
    const before = await changeCount(deskId);
    const own = await errorOf(call(me, 'labels.delete', { deskId, id: parent.id }, 'mcp'));
    expect(own.code).toBe('conflict');
    expect(own.message).toContain('Transport has 1 membership of its own');
    expect(own.message).toContain('labels_removeMember');
    const both = await errorOf(call(me, 'labels.delete', { deskId, id: child.id }, 'mcp'));
    expect(both.code).toBe('conflict');
    expect(both.message).toContain(
      'Shipping has 1 membership of its own and is a member of 1 label',
    );
    expect(await inDesk(deskId, (db) => db.select().from(labels))).toHaveLength(2);
    expect(await changeCount(deskId)).toBe(before);

    // Once the memberships are removed, both can go.
    await call(me, 'labels.removeMember', { deskId, membershipId: edge.id }, 'mcp');
    await call(me, 'labels.removeMember', { deskId, membershipId: asset.id }, 'mcp');
    await call(me, 'labels.delete', { deskId, id: child.id }, 'mcp');
    await call(me, 'labels.delete', { deskId, id: parent.id }, 'mcp');
    expect(await inDesk(deskId, (db) => db.select().from(labels))).toEqual([]);
  });

  it('a member of another team gets not_found on label ops', async () => {
    const owner = await signUp('tim@markets.test', 'mcp');
    const other = await signUp('uma@markets.test', 'mcp');
    const deskId = await personalDesk(owner);
    const lbl = await call(owner, 'labels.upsert', label(deskId, 'Shipping', 0), 'mcp');
    const m = await call(
      owner,
      'labels.addMember',
      { deskId, labelId: lbl.id, memberKind: 'asset', memberId: ZIM },
      'mcp',
    );
    const denied = (op: string, input: unknown) => codeOf(call(other, op, input, 'mcp'));
    expect(await denied('labels.upsert', label(deskId, 'X', 0))).toBe('not_found');
    expect(await denied('labels.delete', { deskId, id: lbl.id })).toBe('not_found');
    expect(
      await denied('labels.addMember', {
        deskId,
        labelId: lbl.id,
        memberKind: 'asset',
        memberId: WMT,
      }),
    ).toBe('not_found');
    expect(
      await denied('labels.endMember', { deskId, membershipId: m.id, until: '2026-01-01' }),
    ).toBe('not_found');
    expect(await denied('labels.removeMember', { deskId, membershipId: m.id })).toBe('not_found');
    expect(await denied('graph.neighbors', { deskId, entityId: ZIM })).toBe('not_found');
  });
});

describe('undo of labels and memberships', () => {
  const setup = async (email: string) => {
    const me = await signUp(email, 'mcp');
    return { me, deskId: await personalDesk(me) };
  };
  const latest = async (me: Awaited<ReturnType<typeof signUp>>, deskId: string) =>
    (await call(me, 'changes.list', { deskId }, 'mcp'))[0];

  it('undoing a label create is refused while a membership refers to it', async () => {
    const { me, deskId } = await setup('xan@markets.test');
    const lbl = await call(me, 'labels.upsert', label(deskId, 'Shipping', 0), 'mcp');
    const created = await latest(me, deskId);
    await call(
      me,
      'labels.addMember',
      { deskId, labelId: lbl.id, memberKind: 'asset', memberId: ZIM },
      'mcp',
    );
    const before = await changeCount(deskId);
    const e = await errorOf(call(me, 'changes.revert', { changeId: created.id }, 'mcp'));
    expect(e.code).toBe('conflict');
    expect(e.message).toContain('1 membership(s) still refer to it');
    expect(e.message).toContain('labels_removeMember');
    expect(await inDesk(deskId, (db) => db.select().from(labels))).toHaveLength(1);
    expect(await changeCount(deskId)).toBe(before);
    // Once the membership is removed the undo works.
    const [m] = await members(deskId);
    await call(me, 'labels.removeMember', { deskId, membershipId: m!.id }, 'mcp');
    await call(me, 'changes.revert', { changeId: created.id }, 'mcp');
    expect(await inDesk(deskId, (db) => db.select().from(labels))).toEqual([]);
  });

  it('undoing a level change is refused when it would break the level rule', async () => {
    const { me, deskId } = await setup('yan@markets.test');
    const parent = await call(me, 'labels.upsert', label(deskId, 'Transport', 1), 'mcp');
    const child = await call(me, 'labels.upsert', label(deskId, 'Shipping', 0), 'mcp');
    await call(me, 'labels.upsert', label(deskId, 'Transport', 3, { id: parent.id }), 'mcp');
    const raised = await latest(me, deskId);
    const edge = await call(
      me,
      'labels.addMember',
      { deskId, labelId: parent.id, memberKind: 'label', memberId: child.id },
      'mcp',
    );
    // Level 0 for the child is fine under 3; lift the child to 2, then undoing Transport's raise breaks it.
    await call(me, 'labels.upsert', label(deskId, 'Shipping', 2, { id: child.id }), 'mcp');
    const e = await errorOf(call(me, 'changes.revert', { changeId: raised.id }, 'mcp'));
    expect(e.code).toBe('conflict');
    expect(e.message).toContain(`membership ${edge.id}`);
    const [row] = await inDesk(deskId, (db) =>
      db.select().from(labels).where(eq(labels.id, parent.id)),
    );
    expect(row!.level).toBe(3);
  });

  it('undoing a removeMember is refused when it would make a cycle or break levels', async () => {
    const { me, deskId } = await setup('zed@markets.test');
    const a = await call(me, 'labels.upsert', label(deskId, 'A', 2), 'mcp');
    const b = await call(me, 'labels.upsert', label(deskId, 'B', 1), 'mcp');
    const add = (labelId: string, memberId: string) =>
      call(me, 'labels.addMember', { deskId, labelId, memberKind: 'label', memberId }, 'mcp');
    const ab = await add(a.id, b.id);
    await call(me, 'labels.removeMember', { deskId, membershipId: ab.id }, 'mcp');
    const removed = await latest(me, deskId);
    // Swap the levels: B ⊃ A is now legal, and restoring A ⊃ B would be a cycle and a level break.
    await call(me, 'labels.upsert', label(deskId, 'A', 0, { id: a.id }), 'mcp');
    await call(me, 'labels.upsert', label(deskId, 'B', 1, { id: b.id }), 'mcp');
    await add(b.id, a.id);
    const before = await changeCount(deskId);
    const e = await errorOf(call(me, 'changes.revert', { changeId: removed.id }, 'mcp'));
    expect(e.code).toBe('conflict');
    expect(e.message).toContain(`Cannot restore membership ${ab.id}`);
    expect(await members(deskId)).toHaveLength(1);
    expect(await changeCount(deskId)).toBe(before);

    // Missing label: remove the member, delete the label, then undo the removal.
    const { me: me2, deskId: d2 } = await setup('zoe@markets.test');
    const l = await call(me2, 'labels.upsert', label(d2, 'Solo', 0), 'mcp');
    const mm = await call(
      me2,
      'labels.addMember',
      { deskId: d2, labelId: l.id, memberKind: 'asset', memberId: ZIM },
      'mcp',
    );
    await call(me2, 'labels.removeMember', { deskId: d2, membershipId: mm.id }, 'mcp');
    const gone = await latest(me2, d2);
    await call(me2, 'labels.delete', { deskId: d2, id: l.id }, 'mcp');
    const m2 = await errorOf(call(me2, 'changes.revert', { changeId: gone.id }, 'mcp'));
    expect(m2.code).toBe('conflict');
    expect(m2.message).toContain('its label no longer exists');
    expect(await members(d2)).toEqual([]);
  });

  it('a harmless undo still works', async () => {
    const { me, deskId } = await setup('abe@markets.test');
    const lbl = await call(me, 'labels.upsert', label(deskId, 'Shipping', 0), 'mcp');
    const m = await call(
      me,
      'labels.addMember',
      { deskId, labelId: lbl.id, memberKind: 'asset', memberId: ZIM },
      'mcp',
    );
    await call(me, 'labels.removeMember', { deskId, membershipId: m.id }, 'mcp');
    await call(me, 'changes.revert', { changeId: (await latest(me, deskId)).id }, 'mcp');
    expect((await members(deskId))[0]!.id).toBe(m.id);
    await call(me, 'changes.revert', { changeId: (await latest(me, deskId)).id }, 'mcp');
    expect(await members(deskId)).toEqual([]);
  });
});

describe('graph.neighbors', () => {
  const chain = async (me: Awaited<ReturnType<typeof signUp>>, deskId: string) => {
    // ZIM → WMT → Freight PPI → FB (META), and a back edge FB → ZIM.
    const ids: string[] = [];
    for (const [fromId, toId] of [
      [ZIM, WMT],
      [WMT, PPI],
      [PPI, META],
      [META, ZIM],
    ] as const)
      ids.push((await call(me, 'exposures.upsert', exposure(deskId, { fromId, toId }), 'mcp')).id);
    return ids;
  };

  it('graph.neighbors respects depth', async () => {
    const me = await signUp('vic@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const [ab, bc, cd] = await chain(me, deskId);
    const out = (depth?: number) =>
      call(me, 'graph.neighbors', { deskId, entityId: ZIM, direction: 'out', depth }, 'mcp');
    const one = await out();
    expect(one.truncated).toBe(false);
    expect(one.edges.map((e: { id: string; depth: number }) => [e.id, e.depth])).toEqual([[ab, 1]]);
    expect(one.edges[0]).toMatchObject({
      fromId: ZIM,
      toId: WMT,
      kind: 'input_cost',
      strength: 0.7,
    });
    const two = await out(2);
    expect(two.edges.map((e: { id: string; depth: number }) => [e.id, e.depth])).toEqual([
      [ab, 1],
      [bc, 2],
    ]);
    const three = await out(3);
    expect(three.edges.map((e: { id: string }) => e.id)).toEqual([ab, bc, cd]);
  });

  it('graph.neighbors follows direction, never revisits, and says when truncated', async () => {
    const me = await signUp('wes@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const [ab, bc, cd, da] = await chain(me, deskId);
    const ask = (input: Record<string, unknown>) =>
      call(me, 'graph.neighbors', { deskId, entityId: ZIM, ...input }, 'mcp');
    // In: the edge into ZIM first, then the one into META.
    const inward = await ask({ direction: 'in', depth: 2 });
    expect(inward.edges.map((e: { id: string; depth: number }) => [e.id, e.depth])).toEqual([
      [da, 1],
      [cd, 2],
    ]);
    // Both, around a ring of four edges: each edge once, at its nearest depth, ordered by depth then id.
    const both = await ask({ depth: 3 });
    const got = both.edges.map((e: { id: string; depth: number }) => [e.id, e.depth]);
    expect(got.map(([, d]: [string, number]) => d)).toEqual([1, 1, 2, 2]);
    expect(new Set(got.map(([id]: [string, number]) => id))).toEqual(new Set([ab, bc, cd, da]));
    expect(got.slice(0, 2).map(([id]: [string, number]) => id)).toEqual([ab, da].sort());
    const capped = await ask({ depth: 3, limit: 3 });
    expect(capped.edges).toHaveLength(3);
    expect(capped.truncated).toBe(true);
    expect((await ask({ entityId: FIXTURE_IDS.BBBY!, depth: 3 })).edges).toEqual([]);
  });
});

describe('notes', () => {
  it('notes.upsert and delete with undo', async () => {
    const me = await signUp('fay@markets.test', 'mcp');
    const deskId = await personalDesk(me);
    const note = await call(
      me,
      'notes.upsert',
      {
        deskId,
        kind: 'writeup',
        title: 'Freight',
        body: 'Rates fell.',
        refs: [{ kind: 'entity', ref: ZIM }],
      },
      'mcp',
    );
    expect(note).toMatchObject({
      kind: 'writeup',
      title: 'Freight',
      refs: [{ kind: 'entity', ref: ZIM }],
    });
    await call(
      me,
      'notes.upsert',
      { deskId, id: note.id, kind: 'writeup', title: 'Freight', body: 'Rates rose.', refs: [] },
      'mcp',
    );
    await call(me, 'notes.delete', { deskId, id: note.id }, 'mcp');
    expect(await inDesk(deskId, (db) => db.select().from(notes))).toEqual([]);

    const [del, upd, add] = await call(me, 'changes.list', { deskId }, 'mcp');
    expect([del.summary, upd.summary, add.summary]).toEqual([
      'Deleted write-up “Freight”',
      'Updated write-up “Freight”',
      'Write-up “Freight”',
    ]);
    // Undo the delete, then the update: the note is back as first written.
    await call(me, 'changes.revert', { changeId: del.id }, 'mcp');
    expect(await codeOf(call(me, 'changes.revert', { changeId: add.id }, 'mcp'))).toBe('conflict');
    await call(me, 'changes.revert', { changeId: upd.id }, 'mcp');
    const [row] = await inDesk(deskId, (db) => db.select().from(notes));
    expect(row).toMatchObject({ id: note.id, body: 'Rates fell.' });
  });
});

describe('undo by agents', () => {
  it("an agent undoes its own change but not a person's", async () => {
    const person = await signUp('kim@markets.test');
    const agent = { ...person, via: 'mcp' as const, clientName: 'Test Agent' };
    const deskId = await personalDesk(person);
    await call(person, 'exposures.upsert', exposure(deskId));
    const [byPerson] = await call(agent, 'changes.list', { deskId }, 'mcp');
    expect(await codeOf(call(agent, 'changes.revert', { changeId: byPerson.id }, 'mcp'))).toBe(
      'forbidden',
    );
    expect(
      await codeOf(call(agent, 'changes.revertGroup', { groupId: byPerson.groupId }, 'mcp')),
    ).toBe('forbidden');
    expect(await inDesk(deskId, (db) => db.select().from(exposures))).toHaveLength(1);

    const own = await call(
      agent,
      'exposures.upsert',
      exposure(deskId, { fromId: ZIM, toId: WMT }),
      'mcp',
    );
    const [byAgent] = await call(agent, 'changes.list', { deskId }, 'mcp');
    expect(byAgent.entityId).toBe(own.id);
    await call(agent, 'changes.revert', { changeId: byAgent.id }, 'mcp');
    const second = await call(
      agent,
      'exposures.upsert',
      exposure(deskId, { fromId: ZIM, toId: WMT }),
      'mcp',
    );
    const [again] = await call(agent, 'changes.list', { deskId }, 'mcp');
    expect(again.entityId).toBe(second.id);
    expect(
      (await call(agent, 'changes.revertGroup', { groupId: again.groupId }, 'mcp')).reverted,
    ).toBe(1);
    // The person's exposure is the one left.
    const rows = await inDesk(deskId, (db) => db.select().from(exposures));
    expect(rows.map((r) => r.fromId)).toEqual([PPI]);
  });
});

describe('access', () => {
  it('a member of another team gets not_found', async () => {
    const owner = await signUp('gus@markets.test');
    const other = await signUp('hal@markets.test', 'mcp');
    const deskId = await personalDesk(owner);
    const made = await call(owner, 'exposures.upsert', exposure(deskId));
    const [change] = await call(owner, 'changes.list', { deskId });

    expect(await codeOf(call(other, 'exposures.upsert', exposure(deskId), 'mcp'))).toBe(
      'not_found',
    );
    expect(await codeOf(call(other, 'exposures.delete', { deskId, id: made.id }, 'mcp'))).toBe(
      'not_found',
    );
    expect(await codeOf(call(other, 'changes.list', { deskId }, 'mcp'))).toBe('not_found');
    expect(await codeOf(call(other, 'changes.revert', { changeId: change.id }, 'mcp'))).toBe(
      'not_found',
    );
    expect(
      await codeOf(call(other, 'changes.revertGroup', { groupId: change.groupId }, 'mcp')),
    ).toBe('not_found');
    // Their own desk does not reach the owner's exposure either.
    const theirs = await personalDesk(other);
    expect(
      await codeOf(call(other, 'exposures.delete', { deskId: theirs, id: made.id }, 'mcp')),
    ).toBe('not_found');
    expect(
      (await call(other, 'desks.list', {}, 'mcp')).map((d: { deskId: string }) => d.deskId),
    ).toEqual([theirs]);
  });
});
