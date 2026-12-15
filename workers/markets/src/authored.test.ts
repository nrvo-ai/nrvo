// Authored data on a desk: exposures checked against the analysis service (a fake over the
// contract fixtures' entities), notes, undo, and access.

import { changes } from '@nrvo/kernel';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AnalysisServiceError, setAnalysisServiceForTests } from './analysis/client.ts';
import { exposures, notes } from './schema/desk.ts';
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
