// Factory's change-log ops. A team's changes live in its team object's change log, so both are
// team ops: changes.list is homed by its teamId, changes.revert by the change id (a scoped id
// naming the team; an unscoped id has no home and answers not_found).

import { cancelsNewer, changes, conflict, defineOp, notFound, revertChange } from '@nrvo/kernel';
import { and, desc, eq, isNull, not, sql } from 'drizzle-orm';
import { preparing } from '../agents.ts';
import { currentObject } from '../objects/current.ts';
import { accountObject } from '../objects/stubs.ts';
import { requireTeam, teamHomeOf, teamRef } from '../scopes.ts';

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Newest first; ties in one millisecond keep record and commit order. */
const newestFirst = [desc(changes.at), desc(changes.seq), desc(sql`rowid`)];

defineOp({
  name: 'changes.list',
  description:
    'Recent changes in a team (newest first): who made each (person or agent), what changed and whether it was undone.',
  kind: 'read',
  surfaces: ['web'],
  home: ({ teamId }) => teamRef(teamId),
  // People's names live in the account object: read them before the transaction.
  async prepare(actor, input) {
    const scope = preparing(actor);
    await requireTeam(scope, input.teamId, 'write');
    const rows = await scope.db
      .select({ actorId: changes.actorId })
      .from(changes)
      .where(eq(changes.teamId, input.teamId))
      .orderBy(...newestFirst)
      .limit(input.limit);
    const ids = [...new Set(rows.flatMap((r) => (r.actorId ? [r.actorId] : [])))];
    return accountObject(currentObject().env).userNames(ids);
  },
  async run(ctx, input, names) {
    await requireTeam(ctx, input.teamId, 'write');
    const rows = await ctx.db
      .select()
      .from(changes)
      .where(eq(changes.teamId, input.teamId))
      .orderBy(...newestFirst)
      .limit(input.limit);
    return rows.map((c) => ({
      id: c.id,
      at: c.at.toISOString(),
      op: c.op,
      entity: c.entity,
      entityId: c.entityId,
      kind: c.kind,
      summary: c.summary,
      via: c.via,
      clientName: c.clientName,
      actorName: c.actorId ? (names[c.actorId] ?? null) : null,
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
  home: ({ changeId }) => teamHomeOf(changeId),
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
          not(cancelsNewer(sql`(select at from ${changes} where id = ${c.id})`)),
        ),
      )
      .orderBy(...newestFirst)
      .limit(1);
    if (latest?.id !== c.id)
      throw conflict('This item changed again since; undo the newer change first.');
    return { changeId: await revertChange(ctx, c) };
  },
});
