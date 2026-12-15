// Authored snapshots rebuilt from the change log: as of a sequence, as of a date, equal to the
// live tables at the current sequence, and valid on the wire (AuthoredSnapshot, AuthoredId).

import type { Actor } from '@nrvo/kernel';
import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { setAnalysisServiceForTests } from './analysis/client.ts';
import { AuthoredId, AuthoredSnapshot, Time } from './analysis/contract.ts';
import { exposures, labels, memberships, notes } from './schema/desk.ts';
import {
  authoredStateAt,
  currentSeq,
  exposureWire,
  labelWire,
  membershipWire,
  referencedRunIds,
  seqAt,
} from './snapshot.ts';
import {
  call,
  FIXTURE_IDS,
  fixtureAnalysis,
  inDesk,
  personalDesk,
  signUp,
} from './test/helpers.ts';

const ZIM = FIXTURE_IDS.ZIM!;
const WMT = FIXTURE_IDS.WMT!;
const PPI = FIXTURE_IDS['Freight PPI']!;

beforeEach(() => setAnalysisServiceForTests(fixtureAnalysis()));

const exposure = (deskId: string, over: Record<string, unknown> = {}) => ({
  deskId,
  fromId: PPI,
  toId: ZIM,
  kind: 'input_cost',
  effect: 'negative',
  strength: 0.7,
  citationDate: '2026-11-30',
  citations: [],
  ...over,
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

const seq = (deskId: string) => inDesk(deskId, (db) => currentSeq(db));
const stateAt = (deskId: string, s: number) => inDesk(deskId, (db) => authoredStateAt(db, s));

async function setup() {
  const me: Actor = await signUp(
    `snap${Math.random().toString(36).slice(2, 8)}@markets.test`,
    'mcp',
  );
  const deskId = await personalDesk(me);
  return { me, deskId, c: (op: string, input: unknown) => call(me, op, input, 'mcp') };
}

describe('authored snapshots', () => {
  it('an empty desk has seq 0 and an empty snapshot at the epoch', async () => {
    const { deskId } = await setup();
    expect(await seq(deskId)).toBe(0);
    const s = await stateAt(deskId, 0);
    expect(AuthoredSnapshot.parse(s)).toEqual({
      seq: 0,
      at: '1970-01-01T00:00:00.000Z',
      exposures: [],
      labels: [],
      memberships: [],
      referencedRunIds: [],
    });
  });

  it('snapshot at the current sequence equals the live tables', async () => {
    const { deskId, c } = await setup();
    const e1 = await c('exposures.upsert', exposure(deskId));
    const e2 = await c('exposures.upsert', exposure(deskId, { fromId: ZIM, toId: WMT }));
    await c('exposures.upsert', exposure(deskId, { id: e1.id, strength: 0.2 }));
    await c('exposures.delete', { deskId, id: e2.id });
    const parent = await c('labels.upsert', label(deskId, 'Transport', 1));
    const kid = await c(
      'labels.upsert',
      label(deskId, 'Container shippers', 0, {
        evidence: [{ kind: 'run', ref: 'r_one' }],
      }),
    );
    const gone = await c('labels.upsert', label(deskId, 'Gone', 0));
    await c('labels.delete', { deskId, id: gone.id });
    await c('labels.addMember', {
      deskId,
      labelId: parent.id,
      memberKind: 'label',
      memberId: kid.id,
    });
    const m = await c('labels.addMember', {
      deskId,
      labelId: kid.id,
      memberKind: 'asset',
      memberId: ZIM,
      since: '2026-02-01',
    });
    await c('labels.endMember', { deskId, membershipId: m.id, until: '2026-06-30' });
    const n = await c('notes.upsert', {
      deskId,
      kind: 'note',
      title: 'n',
      body: 'b',
      refs: [{ kind: 'run', ref: 'r_two' }],
    });
    // Undos: of the note write (a create), and of the endMember (an update).
    const list = await c('changes.list', { deskId });
    const noteChange = list.find((x: { entityId: string }) => x.entityId === n.id);
    await c('changes.revert', { changeId: noteChange.id });
    const endChange = list.find((x: { summary: string }) =>
      x.summary.startsWith('Ended membership'),
    );
    await c('changes.revert', { changeId: endChange.id });

    const live = await inDesk(deskId, async (db) => ({
      exposures: await db.select().from(exposures),
      labels: await db.select().from(labels),
      memberships: await db.select().from(memberships),
      notes: await db.select().from(notes),
    }));
    expect(live.exposures).toHaveLength(1);
    expect(live.notes).toHaveLength(0);
    const snap = await stateAt(deskId, await seq(deskId));
    const known = (rows: { id: string; knownAt: string }[]) =>
      new Map(rows.map((r) => [r.id, r.knownAt]));
    const ke = known(snap.exposures);
    const kl = known(snap.labels);
    const km = known(snap.memberships);
    const byId = <T extends { id: string }>(rows: T[]) =>
      [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(snap.exposures).toEqual(byId(live.exposures.map((r) => exposureWire(r, ke.get(r.id)!))));
    expect(snap.labels).toEqual(byId(live.labels.map((r) => labelWire(r, kl.get(r.id)!))));
    expect(snap.memberships).toEqual(
      byId(live.memberships.map((r) => membershipWire(r, km.get(r.id)!))),
    );
    expect(snap.referencedRunIds).toEqual(
      referencedRunIds(
        live.labels.flatMap((l) => l.evidence),
        live.notes.flatMap((x) => x.refs),
      ),
    );
    expect(snap.referencedRunIds).toEqual(['r_one']);
    expect(snap.memberships.find((x) => x.id === m.id)?.until).toBeNull();
    expect(snap.exposures[0]?.strength).toBe(0.2);
  });

  it('every snapshot built from real op writes parses, with AuthoredId on every authored id', async () => {
    const { deskId, c } = await setup();
    const e = await c('exposures.upsert', exposure(deskId));
    const parent = await c('labels.upsert', label(deskId, 'Transport', 1));
    const kid = await c('labels.upsert', label(deskId, 'Shipping', 0));
    const m1 = await c('labels.addMember', {
      deskId,
      labelId: parent.id,
      memberKind: 'label',
      memberId: kid.id,
    });
    const m2 = await c('labels.addMember', {
      deskId,
      labelId: kid.id,
      memberKind: 'asset',
      memberId: ZIM,
    });
    const snap = AuthoredSnapshot.parse(await stateAt(deskId, await seq(deskId)));
    expect(snap.exposures).toHaveLength(1);
    expect(snap.labels).toHaveLength(2);
    expect(snap.memberships).toHaveLength(2);
    for (const id of [e.id, parent.id, kid.id, m1.id, m2.id])
      expect(AuthoredId.safeParse(id).success).toBe(true);
    const ids = [
      ...snap.exposures.map((x) => x.id),
      ...snap.labels.map((x) => x.id),
      ...snap.memberships.flatMap((x) => [
        x.id,
        x.labelId,
        ...(x.memberKind === 'label' ? [x.memberId] : []),
      ]),
    ];
    for (const id of ids) expect(AuthoredId.safeParse(id).success).toBe(true);
    for (const x of [...snap.exposures, ...snap.labels, ...snap.memberships])
      expect(Time.safeParse(x.knownAt).success).toBe(true);
    expect(Time.safeParse(snap.at).success).toBe(true);
  });

  it('snapshot as of a sequence before an undo', async () => {
    const { deskId, c } = await setup();
    const e = await c('exposures.upsert', exposure(deskId));
    const s1 = await seq(deskId);
    const [change] = await c('changes.list', { deskId });
    await c('changes.revert', { changeId: change.id });
    const s2 = await seq(deskId);
    expect(s2).toBeGreaterThan(s1);
    expect((await stateAt(deskId, s1)).exposures.map((x) => x.id)).toEqual([e.id]);
    expect((await stateAt(deskId, s2)).exposures).toEqual([]);
    // Undoing the undo brings it back, with the seq's own knownAt.
    const [undo] = await c('changes.list', { deskId });
    await c('changes.revert', { changeId: undo.id });
    expect((await stateAt(deskId, await seq(deskId))).exposures.map((x) => x.id)).toEqual([e.id]);
    expect((await stateAt(deskId, s1)).seq).toBe(s1);
  });

  it('seqAt picks the last change at or before a time', async () => {
    const { deskId, c } = await setup();
    await c('exposures.upsert', exposure(deskId));
    await c('exposures.upsert', exposure(deskId, { fromId: ZIM, toId: WMT }));
    await c('labels.upsert', label(deskId, 'L', 0));
    // The clock does not advance within a test: space the log out, one second a change.
    const base = Date.parse('2026-12-01T00:00:00.000Z');
    await inDesk(deskId, async (db) => {
      await db.run(sql`update changes set at = ${base} + rowid * 1000`);
    });
    const rows = (await inDesk(deskId, async (db) =>
      db.all(sql`select rowid as r, at from changes order by rowid`),
    )) as { r: number; at: number }[];
    const [a, b, d] = rows;
    const at = (ms: number) => inDesk(deskId, (db) => seqAt(db, new Date(ms)));
    expect(await at(a!.at - 1)).toBe(0);
    expect(await at(a!.at)).toBe(a!.r);
    expect(await at(b!.at + 999)).toBe(b!.r);
    expect(await at(d!.at + 86_400_000)).toBe(d!.r);
    expect(await seq(deskId)).toBe(d!.r);
    const s = await stateAt(deskId, b!.r);
    expect(s.at).toBe(new Date(b!.at).toISOString());
    expect(s.exposures).toHaveLength(2);
    expect(s.exposures.every((x) => x.knownAt <= s.at)).toBe(true);
  });

  it('a membership ended later still shows since/until as of then', async () => {
    const { deskId, c } = await setup();
    const lbl = await c('labels.upsert', label(deskId, 'Container shippers', 0));
    const m = await c('labels.addMember', {
      deskId,
      labelId: lbl.id,
      memberKind: 'asset',
      memberId: ZIM,
      since: '2026-02-01',
    });
    const s1 = await seq(deskId);
    await c('labels.endMember', { deskId, membershipId: m.id, until: '2026-06-30' });
    const s2 = await seq(deskId);
    const [at1] = (await stateAt(deskId, s1)).memberships;
    const [at2] = (await stateAt(deskId, s2)).memberships;
    expect(at1).toMatchObject({
      id: m.id,
      memberKind: 'asset',
      memberId: ZIM,
      since: '2026-02-01',
      until: null,
    });
    expect(at2).toMatchObject({ id: m.id, since: '2026-02-01', until: '2026-06-30' });
    expect(await stateAt(deskId, s1)).not.toEqual(await stateAt(deskId, s2));
  });

  it('referencedRunIds collects runs from evidence and notes', async () => {
    const { deskId, c } = await setup();
    await c(
      'labels.upsert',
      label(deskId, 'A', 0, {
        evidence: [
          { kind: 'run', ref: 'r_b' },
          { kind: 'run', ref: 'Not An Id', runId: 'r_a' },
          { kind: 'filing', ref: '0001654954-26-001234', runId: 'r_ignored' },
        ],
      }),
    );
    const n = await c('notes.upsert', {
      deskId,
      kind: 'writeup',
      title: 't',
      body: 'b',
      refs: [
        { kind: 'run', ref: 'r_a' },
        { kind: 'run', ref: 'r_c' },
        { kind: 'anchor', ref: 'x' },
      ],
    });
    const s = await seq(deskId);
    expect((await stateAt(deskId, s)).referencedRunIds).toEqual(['r_a', 'r_b', 'r_c']);
    await c('notes.delete', { deskId, id: n.id });
    expect((await stateAt(deskId, await seq(deskId))).referencedRunIds).toEqual(['r_a', 'r_b']);
    expect((await stateAt(deskId, s)).referencedRunIds).toEqual(['r_a', 'r_b', 'r_c']);
  });
});
