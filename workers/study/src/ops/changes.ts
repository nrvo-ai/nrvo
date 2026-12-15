// A space's change log: changes.list and changes.revert, run in the space's object (its log lives
// there). changes.revert is homed by the change id, which names the space's object; an unscoped
// id has no home and answers not_found. Descriptions are Postgres Study's.

import {
  cancelsNewer,
  changes,
  conflict,
  defineOp,
  forbidden,
  homeOfId,
  notFound,
  revertChange,
} from '@nrvo/kernel';
import { and, desc, eq, isNull, not, sql } from 'drizzle-orm';
import { currentObject } from '../objects/current.ts';
import { accountObject } from '../objects/stubs.ts';
import { requireSpace } from '../scopes.ts';

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Newest first; ties in one millisecond keep record and commit order. */
const newestFirst = [desc(changes.at), desc(changes.seq), desc(sql`rowid`)];

defineOp({
  name: 'changes.list',
  description:
    'Recent changes in a space (newest first): who made each (person or agent, and which agent client), what changed and whether it was undone. Undo one with changes_revert.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  home: ({ spaceId }) => ({ kind: 'space', id: spaceId }),
  // People's names live in the account object: read them before the transaction.
  async prepare(actor, input) {
    const { db, role } = currentObject();
    await requireSpace({ actor, db, role }, input.spaceId, 'read');
    const rows = await db
      .select({ actorId: changes.actorId })
      .from(changes)
      .where(eq(changes.showId, input.spaceId))
      .orderBy(...newestFirst)
      .limit(input.limit);
    const ids = [...new Set(rows.flatMap((r) => (r.actorId ? [r.actorId] : [])))];
    return accountObject(currentObject().env).userNames(ids);
  },
  async run(ctx, input, names) {
    await requireSpace(ctx, input.spaceId, 'read');
    const rows = await ctx.db
      .select()
      .from(changes)
      .where(eq(changes.showId, input.spaceId))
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
    'Undo one change of a space (changeId from changes_list): restores what it changed. Only the latest change of an item can be undone (conflict otherwise). Agents can undo only changes agents made; what a person did (approvals, allowlist, document decisions, settings, exports) is forbidden here. The undo is itself a change.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ changeId }) => {
    const home = homeOfId(changeId);
    if (home?.kind !== 'space') throw notFound('Change');
    return home;
  },
  async run(ctx, input) {
    const [c] = await ctx.db.select().from(changes).where(eq(changes.id, input.changeId));
    if (!c?.showId) throw notFound('Change');
    await requireSpace(ctx, c.showId, 'write');
    // Trust decisions are human: an agent may undo or redo only what agents did.
    if (ctx.actor.via === 'mcp' && c.via !== 'mcp')
      throw forbidden('A person made this change; only a person can undo it (in the web app).');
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
