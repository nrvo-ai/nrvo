// The desk's labels and their memberships: a label groups assets (level 0) or labels of a lower
// level. Each write runs in the desk object, records its change with before/after snapshots
// (undo: changes_revert) and tells the desk's clients. An asset member's id is checked with the
// analysis service in `prepare` (the only I/O), like an exposure's endpoints; label members are
// checked in `run` against the desk's own tables.

import {
  type Actor,
  badRequest,
  type Ctx,
  conflict,
  defineOp,
  newScopedId,
  notFound,
  snapshot,
} from '@nrvo/kernel';
import { and, eq, inArray, or } from 'drizzle-orm';
import { analysisService } from '../analysis/client.ts';
import type { EntityHit } from '../analysis/contract.ts';
import type { LabelOut, MembershipOut } from '../kernel.ts';
import { currentObject } from '../objects/current.ts';
import { type LabelRow, labels, type MembershipRow, memberships } from '../schema/desk.ts';
import { deskRef, preparing, requireDesk } from '../scopes.ts';
import { changed, checkEntities, display, iso } from './authored.ts';

const labelOut = (deskId: string, r: LabelRow): LabelOut => ({
  id: r.id,
  deskId,
  name: r.name,
  description: r.description,
  level: r.level,
  specialist: r.specialist,
  weighting: r.weighting,
  evidence: r.evidence,
  createdAt: iso(r.createdAt),
  updatedAt: iso(r.updatedAt),
});

const membershipOut = (deskId: string, r: MembershipRow): MembershipOut => ({
  id: r.id,
  deskId,
  labelId: r.labelId,
  memberKind: r.memberKind,
  memberId: r.memberId,
  since: r.since,
  until: r.until,
  createdAt: iso(r.createdAt),
  updatedAt: iso(r.updatedAt),
});

/** "Label Shipping exposed (level 1)". */
const labelName = (name: string, level: number) => `${name} (level ${level})`;

async function labelRow(ctx: Ctx, id: string): Promise<LabelRow> {
  const [row] = await ctx.db.select().from(labels).where(eq(labels.id, id));
  if (!row) throw notFound('Label');
  return row;
}

async function membershipRow(ctx: Ctx, id: string): Promise<MembershipRow> {
  const [row] = await ctx.db.select().from(memberships).where(eq(memberships.id, id));
  if (!row) throw notFound('Membership');
  return row;
}

/** A member's name for a summary: an asset's ticker (from prepare's lookup), a label's name. */
async function memberName(
  ctx: Ctx,
  m: Pick<MembershipRow, 'memberKind' | 'memberId'>,
  hits: Map<string, EntityHit>,
): Promise<string> {
  if (m.memberKind === 'asset') return display(hits.get(m.memberId), m.memberId);
  const [row] = await ctx.db.select().from(labels).where(eq(labels.id, m.memberId));
  return row?.name ?? m.memberId;
}

/** Best effort, before the transaction: the ticker of an existing asset membership's member. */
async function assetHits(actor: Actor, deskId: string, membershipId: string) {
  const scope = preparing(actor);
  await requireDesk(scope, deskId, 'write');
  const hits = new Map<string, EntityHit>();
  const [row] = await scope.db.select().from(memberships).where(eq(memberships.id, membershipId));
  if (row?.memberKind !== 'asset') return hits;
  const hit = await analysisService(currentObject().env)
    .entities({ ids: [row.memberId] })
    .then(
      (h) => h[0],
      () => undefined,
    );
  if (hit) hits.set(row.memberId, hit);
  return hits;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

defineOp({
  name: 'labels.upsert',
  description:
    'Write a label: a named group of assets (level 0) or of labels of a lower level (level 1, 2, …; a label holds only labels whose level is below its own, so levels also order the hierarchy), with a description, the specialist that wrote it (a short name such as "shipping" or "retail") and its evidence: what supports the grouping, each { kind, ref, runId? } with kind exposure (ref: an exposure id on this desk), anchor (a documents quote anchor), filing (an SEC accession number) or run (ref: a run id of the analysis service). Members are equally weighted. Without id it creates a label; with id (from an earlier answer) it replaces that label\'s fields; a new level is refused with bad_request, naming the membership, when it would break the level rule for the label\'s existing memberships. Add members with labels_addMember. Recorded in the desk\'s change log (changes_list) and undoable (changes_revert). Returns the label.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  async prepare(actor: Actor, input) {
    await requireDesk(preparing(actor), input.deskId, 'write');
  },
  async run(ctx, input) {
    await requireDesk(ctx, input.deskId, 'write');
    const values = {
      name: input.name,
      description: input.description,
      level: input.level,
      specialist: input.specialist,
      evidence: input.evidence,
      updatedAt: new Date(),
    };
    const common = { entity: 'label' as const, showId: null, teamId: input.deskId };
    let row: LabelRow;
    if (input.id) {
      const before = await labelRow(ctx, input.id);
      if (before.level !== input.level)
        await checkLevelChange(ctx, before, input.name, input.level);
      [row] = (await ctx.db
        .update(labels)
        .set(values)
        .where(eq(labels.id, input.id))
        .returning()) as [LabelRow];
      await ctx.record({
        ...common,
        entityId: row.id,
        kind: 'update',
        summary: `Updated label ${labelName(row.name, row.level)}`,
        before: snapshot(before),
        after: snapshot(row),
      });
    } else {
      [row] = (await ctx.db
        .insert(labels)
        .values({ id: newScopedId('lbl', deskRef(input.deskId)), ...values })
        .returning()) as [LabelRow];
      await ctx.record({
        ...common,
        entityId: row.id,
        kind: 'create',
        summary: `Label ${labelName(row.name, row.level)}`,
        after: snapshot(row),
      });
    }
    changed(ctx, input.deskId, 'label', row.id);
    return labelOut(input.deskId, row);
  },
});

/** A label moving to `level` must stay above every label it holds and below every label holding it. */
async function checkLevelChange(ctx: Ctx, before: LabelRow, name: string, level: number) {
  const edges = await ctx.db
    .select()
    .from(memberships)
    .where(
      and(
        eq(memberships.memberKind, 'label'),
        or(eq(memberships.labelId, before.id), eq(memberships.memberId, before.id)),
      ),
    );
  if (!edges.length) return;
  const others = new Map(
    (
      await ctx.db
        .select()
        .from(labels)
        .where(inArray(labels.id, [...new Set(edges.flatMap((e) => [e.labelId, e.memberId]))]))
    ).map((l) => [l.id, l]),
  );
  for (const e of edges) {
    const parent = e.labelId === before.id ? { name, level } : others.get(e.labelId);
    const child = e.memberId === before.id ? { name, level } : others.get(e.memberId);
    if (parent && child && child.level >= parent.level)
      throw badRequest(
        `Level ${level} for ${name} would break membership ${e.id}: ${child.name} (level ${child.level}) is a member of ${parent.name} (level ${parent.level}), and a label holds only labels of a lower level. End or remove that membership first, or pick another level.`,
      );
  }
}

defineOp({
  name: 'labels.delete',
  description:
    'Delete a label of the desk (id from labels_upsert or changes_list). Refused with conflict while the label has memberships of its own (members it holds) or is a member of another label: remove them first with labels_removeMember (labels_endMember only closes a membership and keeps its row, which still blocks deletion). Recorded in the change log and undoable (changes_revert restores it).',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  async prepare(actor: Actor, input) {
    await requireDesk(preparing(actor), input.deskId, 'write');
  },
  async run(ctx, input) {
    await requireDesk(ctx, input.deskId, 'write');
    const before = await labelRow(ctx, input.id);
    const rows = await ctx.db
      .select()
      .from(memberships)
      .where(
        or(
          eq(memberships.labelId, input.id),
          and(eq(memberships.memberKind, 'label'), eq(memberships.memberId, input.id)),
        ),
      );
    const own = rows.filter((m) => m.labelId === input.id).length;
    const inside = rows.length - own;
    if (rows.length)
      throw conflict(
        `${before.name} ${[
          own && `has ${plural(own, 'membership')} of its own`,
          inside && `${own ? 'and ' : ''}is a member of ${plural(inside, 'label')}`,
        ]
          .filter(Boolean)
          .join(
            ' ',
          )}, so it cannot be deleted. Remove them first with labels_removeMember (labels_endMember only closes a membership and keeps its row, which still blocks deletion).`,
      );
    await ctx.db.delete(labels).where(eq(labels.id, input.id));
    await ctx.record({
      entity: 'label',
      entityId: before.id,
      kind: 'delete',
      summary: `Deleted label ${labelName(before.name, before.level)}`,
      showId: null,
      teamId: input.deskId,
      before: snapshot(before),
    });
    changed(ctx, input.deskId, 'label', before.id);
    return { id: before.id, deleted: true as const };
  },
});

defineOp({
  name: 'labels.addMember',
  description:
    "Add a member to a label (labelId from labels_upsert): memberKind asset (memberId: an entity id of the analysis service, e_ followed by 16 letters and digits, never a ticker; an unknown id is refused with bad_request naming the closest entities) or label (memberId: another label of this desk whose level is lower than this label's; adding must not make a label its own ancestor, which is refused with bad_request). since (YYYY-MM-DD, optional) is when the membership started; it stays open until labels_endMember. Adding a member the label already has, ended or not, is refused with conflict. Recorded in the change log and undoable (changes_revert). Returns the membership.",
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  async prepare(actor: Actor, input) {
    await requireDesk(preparing(actor), input.deskId, 'write');
    return input.memberKind === 'asset'
      ? checkEntities([input.memberId])
      : new Map<string, EntityHit>();
  },
  async run(ctx, input, hits) {
    await requireDesk(ctx, input.deskId, 'write');
    const parent = await labelRow(ctx, input.labelId);
    const memberId = input.memberKind === 'asset' ? hits.get(input.memberId)!.id : input.memberId;
    const [existing] = await ctx.db
      .select()
      .from(memberships)
      .where(
        and(
          eq(memberships.labelId, parent.id),
          eq(memberships.memberKind, input.memberKind),
          eq(memberships.memberId, memberId),
        ),
      );
    if (existing)
      throw conflict(
        `Already a member of this label (membership ${existing.id}); use labels.endMember / a new label instead`,
      );
    if (input.memberKind === 'label') {
      const [child] = await ctx.db.select().from(labels).where(eq(labels.id, memberId));
      if (!child)
        throw badRequest(
          `Unknown label id ${memberId} on this desk (ids come from labels_upsert).`,
        );
      // Ended memberships count: history stays acyclic.
      if (child.id !== parent.id && (await reaches(ctx, child.id, parent.id)))
        throw badRequest(
          `Adding ${child.name} to ${parent.name} would make a cycle: ${parent.name} is already inside ${child.name}.`,
        );
      if (child.level >= parent.level)
        throw badRequest(
          `A label holds only labels of a lower level: ${child.name} is level ${child.level}, ${parent.name} is level ${parent.level}.`,
        );
    }
    const [row] = (await ctx.db
      .insert(memberships)
      .values({
        id: newScopedId('mem', deskRef(input.deskId)),
        labelId: parent.id,
        memberKind: input.memberKind,
        memberId,
        since: input.since ?? null,
        until: null,
        updatedAt: new Date(),
      })
      .returning()) as [MembershipRow];
    await ctx.record({
      entity: 'membership',
      entityId: row.id,
      kind: 'create',
      summary: `Membership ${await memberName(ctx, row, hits)} in ${parent.name}`,
      showId: null,
      teamId: input.deskId,
      after: snapshot(row),
    });
    changed(ctx, input.deskId, 'membership', row.id);
    return membershipOut(input.deskId, row);
  },
});

/** Whether label `to` is reachable from label `from` through label → label memberships (ended ones too). */
async function reaches(ctx: Ctx, from: string, to: string): Promise<boolean> {
  const edges = await ctx.db
    .select({ parent: memberships.labelId, child: memberships.memberId })
    .from(memberships)
    .where(eq(memberships.memberKind, 'label'));
  const below = new Map<string, string[]>();
  for (const e of edges) below.set(e.parent, [...(below.get(e.parent) ?? []), e.child]);
  const seen = new Set([from]);
  const todo = [from];
  for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
    if (id === to) return true;
    for (const next of below.get(id) ?? [])
      if (!seen.has(next)) {
        seen.add(next);
        todo.push(next);
      }
  }
  return false;
}

defineOp({
  name: 'labels.endMember',
  description:
    "End a membership (membershipId from labels_addMember or changes_list): it stops belonging on `until` (YYYY-MM-DD, not before its since). The row stays, so the label's past membership is still known; use this when a member left the label. An already ended membership is refused with conflict. Recorded in the change log and undoable (changes_revert). Returns the membership.",
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  prepare: (actor: Actor, input) => assetHits(actor, input.deskId, input.membershipId),
  async run(ctx, input, hits) {
    await requireDesk(ctx, input.deskId, 'write');
    const before = await membershipRow(ctx, input.membershipId);
    if (before.until) throw conflict(`This membership already ended on ${before.until}.`);
    if (before.since && input.until < before.since)
      throw badRequest(`until ${input.until} is before since ${before.since}.`);
    const [row] = (await ctx.db
      .update(memberships)
      .set({ until: input.until, updatedAt: new Date() })
      .where(eq(memberships.id, before.id))
      .returning()) as [MembershipRow];
    const parent = await labelRow(ctx, row.labelId);
    await ctx.record({
      entity: 'membership',
      entityId: row.id,
      kind: 'update',
      summary: `Ended membership ${await memberName(ctx, row, hits)} in ${parent.name} (until ${input.until})`,
      showId: null,
      teamId: input.deskId,
      before: snapshot(before),
      after: snapshot(row),
    });
    changed(ctx, input.deskId, 'membership', row.id);
    return membershipOut(input.deskId, row);
  },
});

defineOp({
  name: 'labels.removeMember',
  description:
    'Delete a membership (membershipId from labels_addMember or changes_list), as if it had never been: for mistakes. When the member stopped belonging, use labels_endMember instead, which keeps the history. Recorded in the change log and undoable (changes_revert restores it).',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  prepare: (actor: Actor, input) => assetHits(actor, input.deskId, input.membershipId),
  async run(ctx, input, hits) {
    await requireDesk(ctx, input.deskId, 'write');
    const before = await membershipRow(ctx, input.membershipId);
    const parent = await labelRow(ctx, before.labelId);
    await ctx.db.delete(memberships).where(eq(memberships.id, before.id));
    await ctx.record({
      entity: 'membership',
      entityId: before.id,
      kind: 'delete',
      summary: `Removed membership ${await memberName(ctx, before, hits)} from ${parent.name}`,
      showId: null,
      teamId: input.deskId,
      before: snapshot(before),
    });
    changed(ctx, input.deskId, 'membership', before.id);
    return { id: before.id, deleted: true as const };
  },
});
