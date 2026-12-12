// Keeping the repos table in step with GitHub, whichever path learns of a repo (the install claim,
// installation events, any event naming its repo). Repo names are unique here but not on GitHub
// over time: a repo deleted and recreated, or renamed, leaves a row under a name now taken.

import { and, eq, ne, notExists, sql } from 'drizzle-orm';
import type { Tx } from '../db.ts';
import { cards, repos } from '../schema.ts';

/**
 * Upsert `list` into installation `installationId`. A stale row holding one of the names makes
 * way: deleted when it is this installation's and no card keeps its history, otherwise moved to
 * the name `owner/name#<id>`, which no GitHub repo can have. Never deletes another installation's
 * row. Run inside a transaction.
 */
export async function upsertRepos(
  tx: Tx,
  installationId: string,
  list: { id: string; fullName: string }[],
): Promise<void> {
  for (const r of list) {
    const stale = and(eq(repos.fullName, r.fullName), ne(repos.id, r.id));
    await tx
      .delete(repos)
      .where(
        and(
          stale,
          eq(repos.installationId, installationId),
          notExists(tx.select({ id: cards.id }).from(cards).where(eq(cards.repoId, repos.id))),
        ),
      );
    await tx
      .update(repos)
      .set({ fullName: sql`${repos.fullName} || '#' || ${repos.id}` })
      .where(stale);
    await tx
      .insert(repos)
      .values({ id: r.id, installationId, fullName: r.fullName })
      .onConflictDoUpdate({ target: repos.id, set: { installationId, fullName: r.fullName } });
  }
}
