// Authored snapshots, rebuilt from the desk's change log. The sequence of a snapshot is a change's
// `rowid` in the kernel's `changes` table (it follows commit order within the object); the state
// as of a sequence is, for each exposure, label, membership and note, the `after` of its latest
// change at or before it (a delete, or the undo of a create, has a null `after`: absent). Undo is
// itself a change (recordRevert) whose `after` is the restored state, so it needs no special case.
// A write that skips ctx.record never shows here: snapshot.test.ts compares the state at the
// current sequence with the live tables.
//
// Everything takes the desk's Db and awaits only it, so an op's `run` and the outbox can call it.

import type { Db } from '@nrvo/kernel';
import { sql } from 'drizzle-orm';
import {
  type AuthoredSnapshot,
  type Exposure,
  Id,
  type Label,
  type Membership,
} from './analysis/contract.ts';
import type { ExposureRow, LabelRow, MembershipRow, NoteRow } from './schema/desk.ts';

const EPOCH = '1970-01-01T00:00:00.000Z';

/** `changes.at` is Unix milliseconds; the wire's Time is ISO 8601 UTC with milliseconds. */
const timeOf = (ms: number): string => new Date(ms).toISOString();

// The row shapes below are what a change's `after` holds (a table row as JSON: dates are strings),
// so each mapper takes only the columns the wire has.

export const exposureWire = (
  r: Pick<ExposureRow, 'id' | 'fromId' | 'toId' | 'kind' | 'effect' | 'strength' | 'citationDate'>,
  knownAt: string,
): Exposure => ({
  id: r.id,
  fromId: r.fromId,
  toId: r.toId,
  kind: r.kind,
  effect: r.effect,
  strength: r.strength,
  citationDate: r.citationDate ?? null,
  knownAt,
});

export const labelWire = (
  r: Pick<LabelRow, 'id' | 'name' | 'level' | 'specialist' | 'weighting'>,
  knownAt: string,
): Label => ({
  id: r.id,
  name: r.name,
  level: r.level,
  specialist: r.specialist,
  weighting: r.weighting ?? 'equal',
  knownAt,
});

export const membershipWire = (
  r: Pick<MembershipRow, 'id' | 'labelId' | 'memberKind' | 'memberId' | 'since' | 'until'>,
  knownAt: string,
): Membership => ({
  id: r.id,
  labelId: r.labelId,
  memberKind: r.memberKind,
  memberId: r.memberId,
  since: r.since ?? null,
  until: r.until ?? null,
  knownAt,
});

/**
 * The run ids named by labels' evidence and notes' refs: entries of kind `run`, by `ref` or
 * `runId`, keeping only values that are wire ids; de-duplicated and sorted.
 */
export function referencedRunIds(
  evidence: { kind: string; ref: string; runId?: string }[],
  refs: { kind: string; ref: string; runId?: string }[],
): string[] {
  const ids = new Set<string>();
  for (const e of [...evidence, ...refs]) {
    if (e.kind !== 'run') continue;
    for (const v of [e.ref, e.runId])
      if (typeof v === 'string' && Id.safeParse(v).success) ids.add(v);
  }
  return [...ids].sort();
}

/** The desk's latest change `rowid` (0 when there is none): the sequence of "now". */
export async function currentSeq(db: Db): Promise<number> {
  const [row] = (await db.all(sql`select coalesce(max(rowid), 0) as seq from changes`)) as {
    seq: number;
  }[];
  return Number(row?.seq ?? 0);
}

/** The latest change `rowid` with `changes.at ≤ at` (0 when none is that old). */
export async function seqAt(db: Db, at: Date): Promise<number> {
  const [row] = (await db.all(
    sql`select coalesce(max(rowid), 0) as seq from changes where at <= ${at.getTime()}`,
  )) as { seq: number }[];
  return Number(row?.seq ?? 0);
}

type Latest = { entity: string; at: number; after: string | null };

/** The authored data as of change sequence `seq`, in the analysis service's snapshot shape. */
export async function authoredStateAt(db: Db, seq: number): Promise<AuthoredSnapshot> {
  // The latest change of each item at or before seq, whatever it did to it.
  const latest = (await db.all(sql`
    select entity, at, after from (
      select entity, at, after,
        row_number() over (partition by entity, entity_id order by rowid desc) as rn
      from changes
      where entity in ('exposure', 'label', 'membership', 'note') and rowid <= ${seq}
    ) where rn = 1 and after is not null
  `)) as Latest[];
  const [head] = (await db.all(
    sql`select at from changes where rowid <= ${seq} order by rowid desc limit 1`,
  )) as { at: number }[];

  const of = <T>(entity: string): { row: T; knownAt: string }[] =>
    latest
      .filter((l) => l.entity === entity)
      .map((l) => ({ row: JSON.parse(l.after as string) as T, knownAt: timeOf(l.at) }));
  const byId = <T extends { id: string }>(rows: T[]) =>
    rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const labelRows = of<LabelRow>('label');
  return {
    seq,
    at: head ? timeOf(head.at) : EPOCH,
    exposures: byId(of<ExposureRow>('exposure').map((x) => exposureWire(x.row, x.knownAt))),
    labels: byId(labelRows.map((x) => labelWire(x.row, x.knownAt))),
    memberships: byId(of<MembershipRow>('membership').map((x) => membershipWire(x.row, x.knownAt))),
    referencedRunIds: referencedRunIds(
      labelRows.flatMap((x) => x.row.evidence ?? []),
      of<NoteRow>('note').flatMap((x) => x.row.refs ?? []),
    ),
  };
}
