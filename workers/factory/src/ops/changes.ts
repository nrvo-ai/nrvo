// Factory's change-log ops, split from account.ts and still on the Postgres platform: the
// change log of team data lives in each team object now. Ported in Task 7 (PORTING.md).

import {
  cancelsNewer,
  changes,
  conflict,
  defineOp,
  notFound,
  revertChange,
  users,
} from '@nrvo/kernel-pg';
import { and, desc, eq, isNull, not, sql } from 'drizzle-orm';
import { requireTeam } from '../scopes.ts';

const iso = (d: Date | null) => (d ? d.toISOString() : null);

defineOp({
  name: 'changes.list',
  description:
    'Recent changes in a team (newest first): who made each (person or agent), what changed and whether it was undone.',
  kind: 'read',
  surfaces: ['web'],
  async run(ctx, input) {
    await requireTeam(ctx, input.teamId, 'write');
    const rows = await ctx.db
      .select({ c: changes, actorName: users.name })
      .from(changes)
      .leftJoin(users, eq(users.id, changes.actorId))
      .where(eq(changes.teamId, input.teamId))
      .orderBy(desc(changes.at))
      .limit(input.limit);
    return rows.map(({ c, actorName }) => ({
      id: c.id,
      at: c.at.toISOString(),
      op: c.op,
      entity: c.entity,
      entityId: c.entityId,
      kind: c.kind,
      summary: c.summary,
      via: c.via,
      clientName: c.clientName,
      actorName,
      revertedAt: iso(c.revertedAt),
    }));
  },
});

defineOp({
  name: 'changes.revert',
  description:
    'Undo one change of a team (changeId from changes_list): restores what it changed. Only the latest change of an item can be undone (conflict otherwise); changes GitHub or the service made need an owner or admin, and lead, installation and orchestrator changes cannot be undone. The undo is itself a change.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, input) {
    const [c] = await ctx.db.select().from(changes).where(eq(changes.id, input.changeId));
    if (!c?.teamId) throw notFound('Change');
    // What GitHub or the service did (no person behind it) is an owner's or admin's to undo.
    const bySystem = c.actorId === null || c.via === 'system';
    await requireTeam(ctx, c.teamId, bySystem ? 'manage' : 'write');
    if (c.revertedAt) throw conflict('This change was already undone.');
    const [latest] = await ctx.db
      .select({ id: changes.id })
      .from(changes)
      .where(
        and(
          eq(changes.entity, c.entity),
          eq(changes.entityId, c.entityId),
          isNull(changes.revertedAt),
          // Compare in SQL: `c.at` as a JS Date has lost its microseconds.
          not(cancelsNewer(sql`(select at from kernel.changes where id = ${c.id})`)),
        ),
      )
      .orderBy(desc(changes.at))
      .limit(1);
    if (latest?.id !== c.id)
      throw conflict('This item changed again since; undo the newer change first.');
    return { changeId: await revertChange(ctx, c) };
  },
});
