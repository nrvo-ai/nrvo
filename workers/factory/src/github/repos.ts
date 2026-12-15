// Keeping a team object's repos table in step with GitHub, whichever path learns of a repo (the
// install claim, installation events, any event naming its repo). Repos are keyed by GitHub's id
// (`github_id`); names are unique within the team but not on GitHub over time: a repo deleted and
// recreated, or renamed, leaves a row under a name now taken.

import { type Db, newScopedId, type ObjectRef } from '@nrvo/kernel';
import { and, eq, ne, notExists, sql } from 'drizzle-orm';
import { cards, repos } from '../schema.ts';

/**
 * Upsert `list` (GitHub ids and names) into installation `installationId`, in team `team`'s
 * object. A stale row holding one of the names makes way: deleted when it is this installation's
 * and no card keeps its history, otherwise moved to the name `owner/name#<githubId>`, which no
 * GitHub repo can have. Never deletes another installation's row. Run inside a transaction.
 */
export async function upsertRepos(
  db: Db,
  team: ObjectRef,
  installationId: string,
  list: { id: string; fullName: string }[],
): Promise<void> {
  for (const r of list) {
    const stale = and(eq(repos.fullName, r.fullName), ne(repos.githubId, r.id));
    await db
      .delete(repos)
      .where(
        and(
          stale,
          eq(repos.installationId, installationId),
          notExists(db.select({ id: cards.id }).from(cards).where(eq(cards.repoId, repos.id))),
        ),
      );
    await db
      .update(repos)
      .set({ fullName: sql`${repos.fullName} || '#' || ${repos.githubId}` })
      .where(stale);
    await db
      .insert(repos)
      .values({
        id: newScopedId('repo', team),
        githubId: r.id,
        installationId,
        fullName: r.fullName,
      })
      .onConflictDoUpdate({
        target: repos.githubId,
        set: { installationId, fullName: r.fullName },
      });
  }
}
