// GET /github/setup: where GitHub sends the installer after "Install". The installer proves with
// their own GitHub token that they administer the account, then the installation joins the team
// that started the install. This is the tenancy boundary for webhooks, so every refusal leaves
// nothing behind. A non-op route: it only completes the claim.

import { changes, newId, publish, scopeTopic, snapshot } from '@nrvo/kernel';
import { and, eq, ne, notExists, sql } from 'drizzle-orm';
import { db } from '../db.ts';
import { cards, installations, installStates, repos } from '../schema.ts';
import { github } from './api.ts';

export const GITHUB_SETUP_ROUTE = '/github/setup';

const to = (path: string) => new Response(null, { status: 302, headers: { Location: path } });
const refuse = (error: 'expired' | 'not_admin' | 'claimed') => to(`/setup?error=${error}`);

export async function handleGitHubSetup(req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const installationId = q.get('installation_id') ?? '';
  const code = q.get('code') ?? '';
  const stateId = q.get('state') ?? '';
  // One use: the state is gone whatever happens next.
  const [state] = stateId
    ? await db.delete(installStates).where(eq(installStates.state, stateId)).returning()
    : [];
  if (!state || state.expiresAt.getTime() < Date.now() || !/^\d+$/.test(installationId) || !code)
    return refuse('expired');

  const gh = github();
  let administers = false;
  try {
    administers = await gh.userAdministers(await gh.exchangeUserCode(code), installationId);
  } catch {
    // A rejected code is no proof of anything.
  }
  if (!administers) return refuse('not_admin');

  const info = await gh.getInstallation(installationId);
  const list = await gh.listInstallationRepos(installationId);
  const claimed = await db.transaction(async (tx) => {
    // Two claims of one installation take turns.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`install:${installationId}`}))`);
    const [before] = await tx
      .select()
      .from(installations)
      .where(eq(installations.id, installationId));
    if (before?.teamId && before.teamId !== state.teamId) return false;
    const [after] = await tx
      .insert(installations)
      .values({
        id: installationId,
        teamId: state.teamId,
        claimedBy: state.userId,
        accountLogin: info.accountLogin,
        accountType: info.accountType,
      })
      .onConflictDoUpdate({
        target: installations.id,
        set: {
          teamId: state.teamId,
          claimedBy: state.userId,
          accountLogin: info.accountLogin,
          accountType: info.accountType,
        },
      })
      .returning();
    for (const r of list) {
      // A repo deleted and recreated has a new id but the same name: the old row makes way, or
      // stays out of the way under a name no one can have when cards keep its history.
      const stale = and(eq(repos.fullName, r.fullName), ne(repos.id, r.id));
      await tx
        .delete(repos)
        .where(
          and(
            stale,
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
    await tx.insert(changes).values({
      id: newId('chg'),
      at: sql`clock_timestamp()`,
      actorId: state.userId,
      via: 'web',
      clientName: null,
      tokenId: null,
      op: 'installations.claim',
      entity: 'installation',
      entityId: after!.id,
      kind: before ? 'update' : 'create',
      summary: `Claimed GitHub App installation on ${after!.accountLogin}`,
      showId: null,
      teamId: state.teamId,
      before: before ? snapshot(before) : null,
      after: snapshot(after),
      groupId: newId('grp'),
    });
    return true;
  });
  if (!claimed) return refuse('claimed');
  publish(scopeTopic('team', state.teamId), {
    type: 'invalidate',
    entity: 'installation',
    id: installationId,
  });
  return to(`/setup?installed=${installationId}`);
}
