// A desk's change log: changes.list, changes.revert and changes.revertGroup, run in the desk's
// object (its log lives there). changes.revert is homed by the change id and changes.revertGroup by
// the group id: both name the desk's object (an unscoped id has no home and answers not_found).

import {
  type Actor,
  cancelsNewer,
  changes,
  conflict,
  defineOp,
  forbidden,
  homeOfId,
  notFound,
  type ObjectRef,
  revertChange,
} from '@nrvo/kernel';
import { and, desc, eq, gt, isNull, ne, not, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { currentObject } from '../objects/current.ts';
import { accountObject } from '../objects/stubs.ts';
import { preparing, requireDesk } from '../scopes.ts';

/** What an agent hears when it tries to undo what a person did. */
const PERSON_MADE = 'A person made this change; only a person can undo it (in the web app).';

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Newest first; ties in one millisecond keep record and commit order. */
const newestFirst = [desc(changes.at), desc(changes.seq), desc(sql`rowid`)];

/** The desk a scoped change or group id names (anything else: not_found). */
function deskOfId(id: string, what: string): ObjectRef {
  const home = homeOfId(id);
  if (home?.kind !== 'desk') throw notFound(what);
  return home;
}

defineOp({
  name: 'changes.list',
  description:
    'Recent changes on a desk (newest first, at most `limit`, default 50): what changed (entity exposure, label, membership or note, its id, create/update/delete and a summary such as "Exposure ZIM → WMT (input_cost)"), who made it (actorName; via mcp for agents, with clientName) and whether it was undone (revertedAt). Every write made by one tool call shares a groupId. Undo one change with changes_revert(changeId) or a whole call with changes_revertGroup(groupId).',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => ({ kind: 'desk', id: deskId }),
  // People's names live in the account object: read them before the transaction.
  async prepare(actor: Actor, input) {
    const scope = preparing(actor);
    await requireDesk(scope, input.deskId, 'read');
    const rows = await scope.db
      .select({ actorId: changes.actorId })
      .from(changes)
      .where(eq(changes.teamId, input.deskId))
      .orderBy(...newestFirst)
      .limit(input.limit);
    const ids = [...new Set(rows.flatMap((r) => (r.actorId ? [r.actorId] : [])))];
    return accountObject(currentObject().env).userNames(ids);
  },
  async run(ctx, input, names) {
    await requireDesk(ctx, input.deskId, 'read');
    const rows = await ctx.db
      .select()
      .from(changes)
      .where(eq(changes.teamId, input.deskId))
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
      groupId: c.groupId,
    }));
  },
});

defineOp({
  name: 'changes.revert',
  description:
    "Undo one change on a desk (changeId from changes_list): restores what it changed (a created item is removed, a deleted one comes back, an update is put back). Only the latest change of an item can be undone (conflict otherwise: undo the newer one first). Agents can undo only changes agents made (via mcp); a person's change is forbidden here and is undone by a person. The undo is itself a change, so undoing it redoes the original. Returns the undo's changeId.",
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ changeId }) => deskOfId(changeId, 'Change'),
  async run(ctx, input) {
    const [c] = await ctx.db.select().from(changes).where(eq(changes.id, input.changeId));
    if (!c?.teamId) throw notFound('Change');
    await requireDesk(ctx, c.teamId, 'write');
    if (ctx.actor.via === 'mcp' && c.via !== 'mcp') throw forbidden(PERSON_MADE);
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

defineOp({
  name: 'changes.revertGroup',
  description:
    'Undo every change one tool call made on a desk, in one step (groupId from changes_list). All or nothing: if an item in the group was changed again later by another call, nothing is undone and it fails with conflict (undo the newer change first; later changes already undone do not count). Agents can undo only groups agents made: a group with a change a person made is forbidden here. Changes of the group already undone one by one are skipped. The undo is recorded as a new group (the returned groupId): undoing that group redoes the call. Returns how many changes were undone.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ groupId }) => deskOfId(groupId, 'Change group'),
  async run(ctx, input) {
    const entries = await ctx.db
      .select()
      .from(changes)
      .where(eq(changes.groupId, input.groupId))
      .orderBy(...newestFirst);
    const deskId = entries[0]?.teamId;
    if (!deskId) throw notFound('Change group');
    await requireDesk(ctx, deskId, 'write');
    if (ctx.actor.via === 'mcp' && entries.some((c) => c.via !== 'mcp'))
      throw forbidden(PERSON_MADE);
    const pending = entries.filter((c) => !c.revertedAt);
    if (!pending.length) throw conflict('This group was already undone.');

    // No item may have changed since: no live change outside the group is newer than the group's
    // own change to the same item (a later change undone again cancels out).
    const own = alias(changes, 'own');
    const [newer] = await ctx.db
      .select({ summary: changes.summary })
      .from(changes)
      .innerJoin(
        own,
        and(
          eq(own.groupId, input.groupId),
          isNull(own.revertedAt),
          eq(own.entity, changes.entity),
          eq(own.entityId, changes.entityId),
          // Later: a later time, or the same millisecond and committed after (rowid).
          or(
            gt(changes.at, own.at),
            and(eq(changes.at, own.at), sql`${changes}.rowid > "own".rowid`),
          ),
        ),
      )
      .where(
        and(
          isNull(changes.revertedAt),
          or(isNull(changes.groupId), ne(changes.groupId, input.groupId)),
          not(cancelsNewer(own.at)),
        ),
      )
      .limit(1);
    if (newer)
      throw conflict(
        `An item in this group changed again since (“${newer.summary}”); undo the newer change first.`,
      );
    // Newest first, so an item changed twice in the call ends up at its first `before`.
    for (const c of pending) await revertChange(ctx, c);
    return { groupId: ctx.groupId, reverted: pending.length };
  },
});
