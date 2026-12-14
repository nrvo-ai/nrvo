// GET /github/setup: where GitHub sends the installer after "Install". The installer proves with
// their own GitHub token that they administer the account, then the installation joins the team
// that started the install. This is the tenancy boundary for webhooks, so every refusal leaves
// nothing behind. A non-op route: it only completes the claim.
//
// Two objects take part, one after the other: the account object takes the install state and
// gives the installation to the team (one transaction); then the op installations.importRepos runs
// in the team object as the installer, bringing in its repos and recording the claim. If the team half fails the claim
// stands and the installer sees error=github; installing again repeats both halves safely.
// Webhook Workflows that were waiting for the claim are woken once the account half is done.

import { routeOp } from '@nrvo/host';
import type { Env } from '../env.ts';
import { CLAIMED_EVENT, type ClaimedPayload } from '../flows/github-event.ts';
import { accountObject } from '../objects/stubs.ts';
import { routerEnv } from '../router.ts';
import { github } from './api.ts';

export const GITHUB_SETUP_ROUTE = '/github/setup';

/** Tell each waiting GitHubEventFlow instance its installation's team (best effort, logged). */
async function wakeWaiters(env: Env, ids: string[], teamId: string): Promise<void> {
  const payload: ClaimedPayload = { teamId };
  for (const id of ids)
    try {
      await (await env.GITHUB_EVENT_FLOW.get(id)).sendEvent({ type: CLAIMED_EVENT, payload });
    } catch (e) {
      console.error('github setup: could not wake a waiting event', (e as Error).message);
    }
}

const to = (path: string) => new Response(null, { status: 302, headers: { Location: path } });
const refuse = (error: 'expired' | 'signin' | 'not_admin' | 'claimed' | 'github') =>
  to(`/setup?error=${error}`);

export async function handleGitHubSetup(req: Request, env: Env): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const installationId = q.get('installation_id') ?? '';
  const code = q.get('code') ?? '';
  const stateId = q.get('state') ?? '';
  const account = accountObject(env);
  // One use: the state is gone whatever happens next.
  const state = stateId ? await account.takeInstallState(stateId) : null;
  if (!state || state.expiresAt.getTime() < Date.now() || !/^\d+$/.test(installationId) || !code)
    return refuse('expired');

  // Only the person who started the install may finish it, signed in: otherwise a link carrying
  // someone else's state would attach a stranger's installation to their team.
  const actor = await account.resolveActor([...req.headers]);
  if (!actor || actor.user.id !== state.userId) return refuse('signin');

  const gh = github(env);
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
  const claimed = await account.claimInstallation({
    installationId,
    teamId: state.teamId,
    userId: state.userId,
    accountLogin: info.accountLogin,
    accountType: info.accountType,
  });
  if (!claimed.ok) return refuse(claimed.error);
  // Events that arrived before the claim waited for it: their Workflows go on to apply them.
  await wakeWaiters(env, claimed.waiters, state.teamId);
  try {
    // An op in the team object, as the installer: the kernel records its change and publishes.
    await routeOp(
      routerEnv(env),
      'installations.importRepos',
      {
        teamId: state.teamId,
        installationId,
        accountLogin: claimed.after.accountLogin,
        repos: list,
        before: claimed.before,
        after: claimed.after,
      },
      actor,
      'internal',
    );
  } catch (e) {
    console.error('github setup: the team could not take the installation', (e as Error).message);
    return refuse('github');
  }
  return to(`/setup?installed=${installationId}`);
}
