// GET /github/setup: where GitHub sends the installer after "Install". The installer proves with
// their own GitHub token that they administer the account, then the installation joins the team
// that started the install. This is the tenancy boundary for webhooks, so every refusal leaves
// nothing behind. A non-op route: it only completes the claim.

import { actorFromSessionToken, sessionTokenFromCookieHeader } from '@nrvo/host';
import { changes, newId, publish, scopeTopic, snapshot } from '@nrvo/kernel';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db.ts';
import { allows, env } from '../env.ts';
import { installations, installStates } from '../schema.ts';
import { accessOf, teamRole } from '../scopes.ts';
import { github } from './api.ts';
import { upsertRepos } from './repos.ts';

export const GITHUB_SETUP_ROUTE = '/github/setup';

const to = (path: string) => new Response(null, { status: 302, headers: { Location: path } });
const refuse = (error: 'expired' | 'signin' | 'not_admin' | 'claimed' | 'github' | 'account') =>
  to(`/setup?error=${error}`);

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

  // Only the person who started the install may finish it, signed in: otherwise a link carrying
  // someone else's state would attach a stranger's installation to their team.
  const actor = await actorFromSessionToken(
    sessionTokenFromCookieHeader(req.headers.get('cookie') ?? undefined),
  );
  if (actor?.user.id !== state.userId) return refuse('signin');

  const gh = github();
  let info: Awaited<ReturnType<typeof gh.getInstallation>>;
  let list: Awaited<ReturnType<typeof gh.listInstallationRepos>>;
  try {
    let token: string;
    try {
      token = await gh.exchangeUserCode(code);
    } catch (e) {
      // A refused code proves nothing; any other failure is GitHub's, not the installer's.
      if ((e as { code?: string }).code === 'bad_request') return refuse('not_admin');
      throw e;
    }
    if (!(await gh.userAdministers(token, installationId))) return refuse('not_admin');
    info = await gh.getInstallation(installationId);
    list = await gh.listInstallationRepos(installationId);
  } catch (e) {
    console.error('github setup: GitHub call failed', (e as { code?: string }).code ?? 'error');
    return refuse('github');
  }
  // While Factory is locked down, only the allowed accounts' installations can be claimed.
  if (!allows(env.allow.accounts, info.accountLogin)) return refuse('account');
  const claimed = await db.transaction(async (tx) => {
    // Two claims of one installation take turns.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`install:${installationId}`}))`);
    const [before] = await tx
      .select()
      .from(installations)
      .where(eq(installations.id, installationId));
    // Still an admin of the team by the time GitHub sends them back.
    if (accessOf(await teamRole({ actor, db: tx } as never, state.teamId)) !== 'manage')
      return 'signin' as const;
    if (before?.teamId && before.teamId !== state.teamId) return 'claimed' as const;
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
    await upsertRepos(tx, installationId, list);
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
    return 'ok' as const;
  });
  if (claimed !== 'ok') return refuse(claimed);
  publish(scopeTopic('team', state.teamId), {
    type: 'invalidate',
    entity: 'installation',
    id: installationId,
  });
  return to(`/setup?installed=${installationId}`);
}
