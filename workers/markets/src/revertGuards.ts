// Undo guards for labels and memberships: the generic revert restores one row, so these refuse a
// restore that would leave a state the ops refuse (an orphan membership, a broken level rule, a
// cycle). Shared with the ops that enforce the same rules.

import { badRequest, type ChangeEntityDef, type Ctx, conflict } from '@nrvo/kernel';
import { and, eq, inArray, or } from 'drizzle-orm';
import { type LabelRow, labels, type MembershipRow, memberships } from './schema/desk.ts';

/** A label moving to `level` must stay above every label it holds and below every label holding it. */
export async function checkLevelChange(
  ctx: Ctx,
  before: LabelRow,
  name: string,
  level: number,
  refuse: (m: string) => Error = badRequest,
) {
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
      throw refuse(
        `Level ${level} for ${name} would break membership ${e.id}: ${child.name} (level ${child.level}) is a member of ${parent.name} (level ${parent.level}), and a label holds only labels of a lower level. Remove that membership first, or pick another level.`,
      );
  }
}

/** Whether label `to` is reachable from label `from` through label → label memberships (ended ones too). */
export async function reaches(ctx: Ctx, from: string, to: string): Promise<boolean> {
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

type Hooks = Pick<ChangeEntityDef, 'beforeRevert'>;

export const labelRevertGuard: Hooks = {
  async beforeRevert(ctx, c) {
    if (c.kind === 'create') {
      const rows = await ctx.db
        .select()
        .from(memberships)
        .where(
          or(
            eq(memberships.labelId, c.entityId),
            and(eq(memberships.memberKind, 'label'), eq(memberships.memberId, c.entityId)),
          ),
        );
      if (rows.length)
        throw conflict(
          `Cannot undo this label's creation: ${rows.length} membership(s) still refer to it (${rows.map((m) => m.id).join(', ')}). Remove them first with labels_removeMember.`,
        );
    } else if (c.kind === 'update' && c.before) {
      const before = c.before as unknown as LabelRow;
      const [current] = await ctx.db.select().from(labels).where(eq(labels.id, c.entityId));
      if (current && current.level !== before.level)
        await checkLevelChange(ctx, current, before.name, before.level, conflict);
    }
  },
};

export const membershipRevertGuard: Hooks = {
  async beforeRevert(ctx, c) {
    if (c.kind !== 'delete' || !c.before) return;
    const m = c.before as unknown as MembershipRow;
    const why = (r: string) =>
      conflict(`Cannot restore membership ${m.id}: ${r}. Add the member again instead.`);
    const [parent] = await ctx.db.select().from(labels).where(eq(labels.id, m.labelId));
    if (!parent) throw why('its label no longer exists');
    const [dupe] = await ctx.db
      .select()
      .from(memberships)
      .where(
        and(
          eq(memberships.labelId, m.labelId),
          eq(memberships.memberKind, m.memberKind),
          eq(memberships.memberId, m.memberId),
        ),
      );
    if (dupe)
      throw conflict(
        `Already a member of this label (membership ${dupe.id}); the removed membership cannot be restored`,
      );
    if (m.memberKind !== 'label') return;
    const [child] = await ctx.db.select().from(labels).where(eq(labels.id, m.memberId));
    if (!child) throw why('the member label no longer exists');
    if (child.level >= parent.level)
      throw why(
        `${child.name} is level ${child.level} and ${parent.name} is level ${parent.level}, and a label holds only labels of a lower level`,
      );
    if (await reaches(ctx, child.id, parent.id))
      throw why(`it would make a cycle: ${parent.name} is already inside ${child.name}`);
  },
};
