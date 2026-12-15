// GET /github/setup: where GitHub sends the installer after "Install". The installer proves with
// their own GitHub token that they administer the account, then the installation joins the team
// that started the install. This is the tenancy boundary for webhooks, so every refusal leaves
// nothing behind. A non-op route: it only completes the claim.
//
// Two objects take part, one after the other: the account object takes the install state and
// gives the installation to the team (one transaction); then the op installations.importRepos runs
// in the team object as the installer, bringing in its repos and recording the claim. If the team half fails the claim
// stands and the installer sees error=github; installing again repeats both halves safely.
//
// Two ways in: an install (installations.start) comes back with its installation_id; a connect
// (installations.connect, GitHub sign-in only) comes back without one, and the installation is
// found among the person's own: those they administer that no team has claimed. One is claimed;
// several send them back to choose (?choose=<login>,...); none is error=none_to_connect.
// Webhook Workflows that were waiting for the claim are woken once the account half is done.

import { routeOp } from '@nrvo/host';
import type { Actor } from '@nrvo/kernel';
import { allows, type Env, settings } from '../env.ts';
import { CLAIMED_EVENT, type ClaimedPayload } from '../flows/github-event.ts';
import type { InstallStateRow } from '../objects/account.ts';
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
const refuse = (
  error:
    | 'expired'
    | 'signin'
    | 'not_admin'
    | 'claimed'
    | 'github'
    | 'none_to_connect'
    | 'already_connected'
    | 'account',
) => to(`/setup?error=${error}`);

export async function handleGitHubSetup(req: Request, env: Env): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const installationId = q.get('installation_id');
  const code = q.get('code') ?? '';
  const stateId = q.get('state') ?? '';
  const account = accountObject(env);
  // One use: the state is gone whatever happens next.
  const state = stateId ? await account.takeInstallState(stateId) : null;
  // An install comes back with its installation id; a connect (GitHub sign-in only) without one.
  const kind = installationId === null ? 'connect' : 'install';
  if (
    !state ||
    state.kind !== kind ||
    state.expiresAt.getTime() < Date.now() ||
    (installationId !== null && !/^\d+$/.test(installationId)) ||
    !code
  )
    return refuse('expired');

  // Only the person who started it may finish it, signed in: otherwise a link carrying someone
  // else's state would attach a stranger's installation to their team.
  const actor = await account.resolveActor([...req.headers]);
  if (!actor || actor.user.id !== state.userId) return refuse('signin');

  const gh = github(env);
  let token: string;
  try {
    token = await gh.exchangeUserCode(code);
  } catch (e) {
    // A refused code proves nothing; any other failure is GitHub's, not the installer's.
    if ((e as { code?: string }).code === 'bad_request') return refuse('not_admin');
    return failed(e);
  }
  if (installationId !== null) {
    try {
      if (!(await gh.userAdministers(token, installationId))) return refuse('not_admin');
    } catch (e) {
      return failed(e);
    }
    return claim(env, actor, state, installationId);
  }

  // Connect: the person's installations of the App that they administer and no team has claimed,
  // narrowed to the account they chose. Nothing is listed before GitHub has said whose they are.
  let candidates: { id: string; accountLogin: string }[] = [];
  // Whether one of them is this team's already (said so, rather than "nothing to connect").
  let connectedHere = false;
  try {
    const wanted = state.accountLogin?.toLowerCase();
    for (const i of await gh.listUserInstallations(token)) {
      if (wanted && i.accountLogin.toLowerCase() !== wanted) continue;
      const owner = await account.teamOfInstallation(i.id);
      if (owner === state.teamId) connectedHere = true;
      if (owner) continue;
      if (await gh.userAdministers(token, i.id)) candidates.push(i);
    }
  } catch (e) {
    return failed(e);
  }
  candidates = candidates.sort((a, b) => a.accountLogin.localeCompare(b.accountLogin));
  if (!candidates.length) return refuse(connectedHere ? 'already_connected' : 'none_to_connect');
  if (candidates.length > 1)
    return to(
      `/setup?choose=${candidates.map((c) => encodeURIComponent(c.accountLogin)).join(',')}`,
    );
  return claim(env, actor, state, candidates[0]!.id);
}

function failed(e: unknown): Response {
  console.error('github setup: GitHub call failed', (e as { code?: string }).code ?? 'error');
  return refuse('github');
}

/**
 * Give installation `installationId` to the state's team: the account half (one transaction),
 * then the deliveries that waited for it, then the team half as the installer. The person was
 * checked as an administrator of the installation before this.
 */
async function claim(
  env: Env,
  actor: Actor,
  state: InstallStateRow,
  installationId: string,
): Promise<Response> {
  const gh = github(env);
  let info: Awaited<ReturnType<typeof gh.getInstallation>>;
  let list: Awaited<ReturnType<typeof gh.listInstallationRepos>>;
  try {
    info = await gh.getInstallation(installationId);
    list = await gh.listInstallationRepos(installationId);
  } catch (e) {
    return failed(e);
  }
  // While Factory is locked down, only the allowed accounts' installations can be claimed.
  if (!allows(settings(env).allow.accounts, info.accountLogin)) return refuse('account');
  const claimed = await accountObject(env).claimInstallation({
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
