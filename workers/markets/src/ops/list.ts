// authored.list: the desk's own items by kind, paged, so an agent can read what has been written
// (notes and write-ups, labels, memberships, exposures). It reads the desk's tables only: no call
// to the analysis service.

import { badRequest, defineOp } from '@nrvo/kernel';
import { and, desc, eq, lt, or, type SQL } from 'drizzle-orm';
import type { AuthoredListOut } from '../kernel.ts';
import { exposures, labels, memberships, notes } from '../schema/desk.ts';
import { deskRef, preparing, requireDesk } from '../scopes.ts';
import { exposureOut, noteOut } from './authored.ts';
import { labelOut, membershipOut } from './labels.ts';

const KINDS = {
  exposure: { table: exposures, out: exposureOut },
  label: { table: labels, out: labelOut },
  membership: { table: memberships, out: membershipOut },
  note: { table: notes, out: noteOut },
} as const;

/**
 * A cursor is `<kind>|<labelId or ->|<updatedAt ms>|<id>` of the last item of the page before; it
 * only works for the same kind and label filter.
 */
function decodeCursor(cursor: string, scope: string): { at: Date; id: string } {
  const [kind = '', label = '', ms = '', ...rest] = cursor.split('|');
  const id = rest.join('|');
  if (`${kind}|${label}` !== scope || !/^\d{1,15}$/.test(ms) || !id)
    throw badRequest('cursor: not a cursor of this authored_list query (same kind and labelId).');
  return { at: new Date(Number(ms)), id };
}

defineOp({
  name: 'authored.list',
  description:
    "List what has been written on the desk, one kind at a time, newest-updated first, in pages. kind exposure: directed links { id, fromId, toId (entity ids from market_entities), kind, effect, strength 0..1, citationDate, citations, note }. kind label: groups { id, name, description, level, specialist, weighting, evidence }; read the desk's labels before adding your own (ids for labels_addMember and labels_upsert come from here or from the write's answer). kind membership: { id, labelId, memberKind (asset: memberId is an entity id; label: memberId is a label id), memberId, since, until (YYYY-MM-DD; until set means it ended) }; labelId (a label id) lists only that label's memberships and is refused for other kinds. kind note: notes and longer write-ups { id, kind (note|writeup), title, body, refs } from notes_upsert, the way to read earlier research. Every item has deskId, createdAt and updatedAt (ISO 8601 UTC). limit 1..200, default 50. Returns { items, nextCursor }: pass nextCursor as cursor for the next page; null when there is none. Reads the desk's own data only (not the analysis service); nothing is written.",
  kind: 'read',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  async prepare(actor, input) {
    await requireDesk(preparing(actor), input.deskId, 'read');
  },
  async run(ctx, input): Promise<AuthoredListOut> {
    await requireDesk(ctx, input.deskId, 'read');
    if (input.labelId && input.kind !== 'membership')
      throw badRequest('labelId filters memberships only; use kind membership.');
    const { table, out } = KINDS[input.kind];
    const scope = `${input.kind}|${input.labelId ?? '-'}`;
    const where: (SQL | undefined)[] = [];
    if (input.labelId) where.push(eq(memberships.labelId, input.labelId));
    if (input.cursor) {
      const c = decodeCursor(input.cursor, scope);
      where.push(or(lt(table.updatedAt, c.at), and(eq(table.updatedAt, c.at), lt(table.id, c.id))));
    }
    const rows = (await ctx.db
      .select()
      .from(table)
      .where(and(...where))
      .orderBy(desc(table.updatedAt), desc(table.id))
      .limit(input.limit + 1)) as { id: string; updatedAt: Date }[];
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      // biome-ignore lint/suspicious/noExplicitAny: one row shape per kind, picked by `kind`
      items: page.map((r) => (out as any)(input.deskId, r)),
      nextCursor:
        rows.length > input.limit && last
          ? `${scope}|${last.updatedAt.getTime()}|${last.id}`
          : null,
    };
  },
});
