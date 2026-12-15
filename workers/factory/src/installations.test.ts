// Claiming a GitHub App installation: the start op, the setup redirect and the checks between.
// Installations and install round trips live in the account object; repos and the claim's
// change in the team object.

import { env, SELF } from 'cloudflare:test';
import { mcpTools, teamMembers } from '@nrvo/host';
import { badRequest, changes, unavailable } from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from './env.ts';
import { useGitHub } from './github/api.ts';
import { type FakeGitHub, fakeGitHub } from './github/fake.ts';
import { clearProtectionCache } from './github/protection.ts';
import { handleGitHubSetup } from './github/setup.ts';
import { installations, installStates, repos } from './schema.ts';
import {
  call,
  codeOf,
  cookieOf,
  idIn,
  inAccount,
  inTeam,
  setAccountSetting,
  signUp,
} from './test/helpers.ts';

let gh: FakeGitHub;

beforeEach(async () => {
  clearProtectionCache();
  gh = fakeGitHub();
  useGitHub(gh);
  await setAccountSetting('GITHUB_APP_SLUG', 'factory-test');
});

async function teamOf(email: string) {
  const actor = await signUp(email);
  const [team] = await call(actor, 'teams.list', {});
  return { actor, teamId: team.id as string };
}

/** Starts an install and returns the setup URL GitHub would redirect the installer to. */
async function start(actor: Awaited<ReturnType<typeof signUp>>, teamId: string, id = '42') {
  const { installUrl } = await call(actor, 'installations.start', { teamId });
  const state = new URL(installUrl).searchParams.get('state')!;
  return {
    installUrl,
    state,
    url: `http://x/github/setup?installation_id=${id}&code=c&state=${state}`,
  };
}

/** GitHub's redirect, as seen by a browser signed in as `who` (or by nobody). */
const setup = async (url: string, who?: Awaited<ReturnType<typeof signUp>>) =>
  handleGitHubSetup(new Request(url, { headers: who ? { cookie: await cookieOf(who) } : {} }), env);
const where = (r: Response) => r.headers.get('location');

/** Starts a connect and returns the URL GitHub's sign-in would send the person back to. */
async function connect(actor: Awaited<ReturnType<typeof signUp>>, teamId: string, login?: string) {
  await setAccountSetting('GITHUB_APP_CLIENT_ID', 'Iv-test');
  const { connectUrl } = await call(actor, 'installations.connect', {
    teamId,
    ...(login ? { accountLogin: login } : {}),
  });
  const state = new URL(connectUrl).searchParams.get('state')!;
  return { state, url: `http://x/github/setup?code=c&state=${state}` };
}

const org = (id: string, accountLogin: string) => ({
  id,
  accountLogin,
  accountType: 'Organization' as const,
});

describe('installations', () => {
  it('claims an installation for an org admin', async () => {
    const { actor, teamId } = await teamOf('claim@x.io');
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    gh.installationRepos.set('42', [{ id: '7', fullName: 'acme/web' }]);
    const { installUrl, url } = await start(actor, teamId);
    expect(installUrl).toMatch(
      /^https:\/\/github\.com\/apps\/[^/]+\/installations\/new\?state=fis_/,
    );

    const res = await setup(url, actor);
    expect(res.status).toBe(302);
    expect(where(res)).toBe('/setup?installed=42');
    const [row] = await inAccount((db) =>
      db.select().from(installations).where(eq(installations.id, '42')),
    );
    expect(row).toMatchObject({ teamId, accountLogin: 'acme', claimedBy: actor.user.id });
    expect(await call(actor, 'installations.list', { teamId })).toEqual([
      {
        id: '42',
        accountLogin: 'acme',
        accountType: 'Organization',
        suspended: false,
        claimedBy: actor.user.id,
        repos: [
          { id: expect.stringMatching(/^repo_team\./), installationId: '42', fullName: 'acme/web' },
        ],
      },
    ]);
    const logged = await inTeam(teamId, (db) =>
      db.select().from(changes).where(eq(changes.entityId, '42')),
    );
    expect(logged).toMatchObject([{ actorId: actor.user.id, via: 'web', teamId }]);
  });

  it('claims an installation the webhook already stored unclaimed, and replaces a recreated repo', async () => {
    const { actor, teamId } = await teamOf('webhook-first@x.io');
    await inAccount((db) =>
      db
        .insert(installations)
        .values({ id: '42', teamId: null, accountLogin: 'acme', accountType: 'Organization' }),
    );
    const old = idIn(teamId, 'repo');
    await inTeam(teamId, (db) =>
      db
        .insert(repos)
        .values({ id: old, githubId: 'old', installationId: '42', fullName: 'acme/web' }),
    );
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    gh.installationRepos.set('42', [{ id: 'new', fullName: 'acme/web' }]);
    expect(where(await setup((await start(actor, teamId)).url, actor))).toBe('/setup?installed=42');
    const [install] = await call(actor, 'installations.list', { teamId });
    const ids = install.repos.map((r: { id: string }) => r.id);
    // Repo ids are scoped: the recreated repo is a new row, the old one is gone.
    expect(ids).toHaveLength(1);
    expect(ids[0]).not.toBe(old);
  });

  it('lists each installation with its own repos, sorted, and nothing of other teams', async () => {
    const { actor, teamId } = await teamOf('grouped@x.io');
    expect(await call(actor, 'installations.list', { teamId })).toEqual([]);
    await inAccount((db) =>
      db.insert(installations).values([
        { id: '51', teamId, accountLogin: 'acme', accountType: 'Organization', suspended: true },
        { id: '52', teamId, accountLogin: 'ana', accountType: 'User' },
        { id: '53', teamId: 'team_other', accountLogin: 'else', accountType: 'User' },
      ]),
    );
    const repo = (installationId: string, fullName: string) => ({
      id: idIn(teamId, 'repo'),
      githubId: fullName,
      installationId,
      fullName,
    });
    await inTeam(teamId, (db) =>
      db
        .insert(repos)
        .values([
          repo('51', 'acme/zeta'),
          repo('52', 'ana/site'),
          repo('51', 'acme/alpha'),
          repo('53', 'else/x'),
          repo('', 'gone/kept'),
        ]),
    );
    const list = await call(actor, 'installations.list', { teamId });
    expect(
      list.map((i: { id: string; suspended: boolean; repos: { fullName: string }[] }) => [
        i.id,
        i.suspended,
        i.repos.map((r) => r.fullName),
      ]),
    ).toEqual([
      ['51', true, ['acme/alpha', 'acme/zeta']],
      ['52', false, ['ana/site']],
    ]);
  });

  it('repos.protection reports each repo, and only to the team', async () => {
    const a = await teamOf('prot-a@x.io');
    const b = await teamOf('prot-b@x.io');
    await inAccount((db) =>
      db
        .insert(installations)
        .values({ id: '61', teamId: a.teamId, accountLogin: 'acme', accountType: 'Organization' }),
    );
    const ids = {
      api: idIn(a.teamId, 'repo'),
      web: idIn(a.teamId, 'repo'),
      www: idIn(a.teamId, 'repo'),
    };
    await inTeam(a.teamId, (db) =>
      db.insert(repos).values([
        { id: ids.www, githubId: 'g3', installationId: '61', fullName: 'acme/www' },
        { id: ids.api, githubId: 'g1', installationId: '61', fullName: 'acme/api' },
        { id: ids.web, githubId: 'g2', installationId: '61', fullName: 'acme/web' },
      ]),
    );
    gh.protection.set('acme/web', { protected: false, reason: 'no approval rule' });
    gh.protection.set('acme/www', { protected: false, unknown: true, reason: 'GitHub: rules' });
    expect(await call(a.actor, 'repos.protection', { teamId: a.teamId })).toEqual([
      { repoId: ids.api, protected: true, unknown: false, reason: null },
      { repoId: ids.web, protected: false, unknown: false, reason: 'no approval rule' },
      { repoId: ids.www, protected: false, unknown: true, reason: 'GitHub: rules' },
    ]);
    expect(await codeOf(call(b.actor, 'repos.protection', { teamId: a.teamId }))).toBe('not_found');
  });

  it('refuses an installation on an account off FACTORY_GITHUB_ACCOUNTS', async () => {
    const { actor, teamId } = await teamOf('offlist@x.io');
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    gh.installationRepos.set('42', [{ id: '7', fullName: 'acme/web' }]);
    const locked = (accounts: string) => ({ ...env, FACTORY_GITHUB_ACCOUNTS: accounts }) as Env;
    const as = async (url: string, e: Env) =>
      handleGitHubSetup(new Request(url, { headers: { cookie: await cookieOf(actor) } }), e);
    expect(where(await as((await start(actor, teamId)).url, locked('nrvo-ai')))).toBe(
      '/setup?error=account',
    );
    expect(
      await inAccount((db) => db.select().from(installations).where(eq(installations.id, '42'))),
    ).toEqual([]);
    expect(where(await as((await start(actor, teamId)).url, locked('ACME')))).toBe(
      '/setup?installed=42',
    );
  });

  it('refuses a non-admin', async () => {
    const { actor, teamId } = await teamOf('nonadmin@x.io');
    gh.installationRepos.set('42', [{ id: '7', fullName: 'acme/web' }]);
    const res = await setup((await start(actor, teamId)).url, actor);
    expect(where(res)).toBe('/setup?error=not_admin');
    expect(await inAccount((db) => db.select().from(installations))).toEqual([]);
    expect(
      await inTeam(teamId, (db) => db.select().from(repos).where(eq(repos.installationId, '42'))),
    ).toEqual([]);
  });

  it('refuses an expired or reused state', async () => {
    const { actor, teamId } = await teamOf('reuse@x.io');
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    const { url, state } = await start(actor, teamId);
    expect(where(await setup(url, actor))).toBe('/setup?installed=42');
    expect(where(await setup(url, actor))).toBe('/setup?error=expired');

    const again = await start(actor, teamId);
    await inAccount((db) =>
      db
        .update(installStates)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(installStates.state, again.state)),
    );
    expect(where(await setup(again.url, actor))).toBe('/setup?error=expired');
    expect(
      where(await setup('http://x/github/setup?installation_id=42&code=c&state=nope', actor)),
    ).toBe('/setup?error=expired');
    expect(state).not.toBe(again.state);
  });

  it("cannot steal another team's installation", async () => {
    const a = await teamOf('owner-a@x.io');
    const b = await teamOf('owner-b@x.io');
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    expect(where(await setup((await start(a.actor, a.teamId)).url, a.actor))).toBe(
      '/setup?installed=42',
    );
    expect(where(await setup((await start(b.actor, b.teamId)).url, b.actor))).toBe(
      '/setup?error=claimed',
    );
    const [row] = await inAccount((db) =>
      db.select().from(installations).where(eq(installations.id, '42')),
    );
    expect(row!.teamId).toBe(a.teamId);
  });

  it('needs the admin role to start and the team to list', async () => {
    const a = await teamOf('start-a@x.io');
    const b = await teamOf('start-b@x.io');
    expect(await codeOf(call(b.actor, 'installations.start', { teamId: a.teamId }))).toBe(
      'not_found',
    );
    expect(await codeOf(call(b.actor, 'installations.list', { teamId: a.teamId }))).toBe(
      'not_found',
    );
    expect(await codeOf(call(a.actor, 'installations.list', { teamId: a.teamId }, 'mcp'))).toBe(
      'not_found',
    );
    expect(
      await codeOf(call(a.actor, 'installations.start', { teamId: a.teamId }, 'mcp')),
    ).not.toBe('ok');
  });

  it('connect: an admin gets a GitHub sign-in URL carrying a single-use connect state', async () => {
    const a = await teamOf('connect-a@x.io');
    const b = await teamOf('connect-b@x.io');
    await setAccountSetting('GITHUB_APP_CLIENT_ID', 'Iv-test');
    const { connectUrl } = await call(a.actor, 'installations.connect', {
      teamId: a.teamId,
      accountLogin: 'nrvo-ai',
    });
    const url = new URL(connectUrl);
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('Iv-test');
    const state = url.searchParams.get('state')!;
    expect(state).toMatch(/^fis_/);
    const [row] = await inAccount((db) =>
      db.select().from(installStates).where(eq(installStates.state, state)),
    );
    expect(row).toMatchObject({
      kind: 'connect',
      accountLogin: 'nrvo-ai',
      teamId: a.teamId,
      userId: a.actor.user.id,
    });
    expect(await codeOf(call(b.actor, 'installations.connect', { teamId: a.teamId }))).toBe(
      'not_found',
    );
    expect(mcpTools().tools.map((t) => t.name)).not.toContain('installations_connect');
    await setAccountSetting('GITHUB_APP_CLIENT_ID', null);
    expect(await codeOf(call(a.actor, 'installations.connect', { teamId: a.teamId }))).toBe(
      'unavailable',
    );
  });

  it('only the signed-in installer, still an admin, can finish the claim', async () => {
    const a = await teamOf('csrf-a@x.io');
    const stranger = await teamOf('csrf-victim@x.io');
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    const nothing = async () => {
      expect(await inAccount((db) => db.select().from(installations))).toEqual([]);
      expect(await inAccount((db) => db.select().from(installStates))).toEqual([]);
    };
    // The victim follows a link carrying a's state: a different user's session.
    expect(where(await setup((await start(a.actor, a.teamId)).url, stranger.actor))).toBe(
      '/setup?error=signin',
    );
    await nothing();
    // No session at all.
    expect(where(await setup((await start(a.actor, a.teamId)).url))).toBe('/setup?error=signin');
    await nothing();
    // The installer, demoted to member meanwhile.
    const owner = await teamOf('demoted-owner@x.io');
    const member = await signUp('demoted@x.io');
    await inAccount((db) =>
      db
        .insert(teamMembers)
        .values({ teamId: owner.teamId, userId: member.user.id, role: 'admin' }),
    );
    const { url } = await start(member, owner.teamId);
    await inAccount((db) =>
      db.update(teamMembers).set({ role: 'member' }).where(eq(teamMembers.userId, member.user.id)),
    );
    expect(where(await setup(url, member))).toBe('/setup?error=signin');
    await nothing();
  });

  it('sends GitHub failures to /setup?error=github and a refused code to not_admin', async () => {
    const { actor, teamId } = await teamOf('ghfail@x.io');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    gh.exchangeUserCode = async () => {
      throw unavailable('GitHub could not be reached.');
    };
    expect(where(await setup((await start(actor, teamId)).url, actor))).toBe('/setup?error=github');
    gh.exchangeUserCode = async () => {
      throw badRequest('GitHub did not accept the sign-in code.');
    };
    expect(where(await setup((await start(actor, teamId)).url, actor))).toBe(
      '/setup?error=not_admin',
    );
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    gh.exchangeUserCode = async () => 'tok';
    gh.listInstallationRepos = async () => {
      throw unavailable('down');
    };
    expect(where(await setup((await start(actor, teamId)).url, actor))).toBe('/setup?error=github');
    expect(await inAccount((db) => db.select().from(installations))).toEqual([]);
    log.mockRestore();
  });

  it('connect claims the one unclaimed installation the person administers', async () => {
    const { actor, teamId } = await teamOf('connect-one@x.io');
    gh.userToken = 'tok';
    gh.userInstallations.set('tok', [org('42', 'acme')]);
    gh.admins.add('tok:42');
    gh.installationRepos.set('42', [{ id: '7', fullName: 'acme/web' }]);
    expect(where(await setup((await connect(actor, teamId)).url, actor))).toBe(
      '/setup?installed=42',
    );
    expect(await call(actor, 'installations.list', { teamId })).toMatchObject([
      { id: '42', accountLogin: 'acme', repos: [{ fullName: 'acme/web' }] },
    ]);
  });

  it('connect offers a choice when several qualify, then claims the named one', async () => {
    const { actor, teamId } = await teamOf('connect-two@x.io');
    gh.userToken = 'tok';
    gh.userInstallations.set('tok', [org('43', 'beta'), org('42', 'acme')]);
    gh.admins.add('tok:42');
    gh.admins.add('tok:43');
    expect(where(await setup((await connect(actor, teamId)).url, actor))).toBe(
      '/setup?choose=acme,beta',
    );
    expect(await inAccount((db) => db.select().from(installations))).toEqual([]);
    expect(where(await setup((await connect(actor, teamId, 'BETA')).url, actor))).toBe(
      '/setup?installed=43',
    );
  });

  it('connect skips installations not administered or claimed by any team', async () => {
    const mine = await teamOf('connect-mine@x.io');
    const other = await teamOf('connect-other@x.io');
    gh.userToken = 'tok';
    gh.admins.add('tok:43');
    expect(
      where(await setup((await start(other.actor, other.teamId, '43')).url, other.actor)),
    ).toBe('/setup?installed=43');
    gh.userInstallations.set('tok', [org('42', 'acme'), org('43', 'beta')]);
    expect(where(await setup((await connect(mine.actor, mine.teamId)).url, mine.actor))).toBe(
      '/setup?error=none_to_connect',
    );
  });

  it('connect says so when the only installation is already this team’s', async () => {
    const { actor, teamId } = await teamOf('connect-here@x.io');
    gh.userToken = 'tok';
    gh.admins.add('tok:44');
    expect(where(await setup((await start(actor, teamId, '44')).url, actor))).toBe(
      '/setup?installed=44',
    );
    gh.userInstallations.set('tok', [org('44', 'gamma')]);
    expect(where(await setup((await connect(actor, teamId)).url, actor))).toBe(
      '/setup?error=already_connected',
    );
  });

  it('connect refuses a state past its 15 minutes', async () => {
    const { actor, teamId } = await teamOf('connect-late@x.io');
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    gh.userInstallations.set('tok', [org('42', 'acme')]);
    const { state, url } = await connect(actor, teamId);
    await inAccount((db) =>
      db
        .update(installStates)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(installStates.state, state)),
    );
    expect(where(await setup(url, actor))).toBe('/setup?error=expired');
    expect(await inAccount((db) => db.select().from(installations))).toEqual([]);
  });

  it('connect and install states do not cross', async () => {
    const { actor, teamId } = await teamOf('connect-cross@x.io');
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    gh.userInstallations.set('tok', [org('42', 'acme')]);
    const c = await connect(actor, teamId);
    expect(
      where(await setup(`http://x/github/setup?installation_id=42&code=c&state=${c.state}`, actor)),
    ).toBe('/setup?error=expired');
    const i = await start(actor, teamId);
    expect(where(await setup(`http://x/github/setup?code=c&state=${i.state}`, actor))).toBe(
      '/setup?error=expired',
    );
    expect(await inAccount((db) => db.select().from(installations))).toEqual([]);
  });

  it('connect: wrong person, refused code and GitHub failure', async () => {
    const { actor, teamId } = await teamOf('connect-fail@x.io');
    const stranger = await signUp('connect-stranger@x.io');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    gh.userInstallations.set('tok', [org('42', 'acme')]);
    expect(where(await setup((await connect(actor, teamId)).url, stranger))).toBe(
      '/setup?error=signin',
    );
    const exchange = gh.exchangeUserCode;
    gh.exchangeUserCode = async () => {
      throw badRequest('GitHub did not accept the sign-in code.');
    };
    expect(where(await setup((await connect(actor, teamId)).url, actor))).toBe(
      '/setup?error=not_admin',
    );
    gh.exchangeUserCode = exchange;
    gh.listUserInstallations = async () => {
      throw unavailable('down');
    };
    expect(where(await setup((await connect(actor, teamId)).url, actor))).toBe(
      '/setup?error=github',
    );
    expect(await inAccount((db) => db.select().from(installations))).toEqual([]);
    log.mockRestore();
  });

  it('refuses to start without a configured app slug', async () => {
    const { actor, teamId } = await teamOf('noslug@x.io');
    await setAccountSetting('GITHUB_APP_SLUG', null);
    expect(await codeOf(call(actor, 'installations.start', { teamId }))).toBe('unavailable');
  });

  it("the claim's team half (installations.importRepos) is internal: no catalog, no RPC", async () => {
    const { actor, teamId } = await teamOf('internal@x.io');
    const input = {
      teamId,
      installationId: '42',
      accountLogin: 'acme',
      repos: [{ id: '7', fullName: 'acme/web' }],
      before: null,
      after: { id: '42' },
    };
    expect(mcpTools().tools.map((t) => t.name)).not.toContain('installations_importRepos');
    expect(await codeOf(call(actor, 'installations.importRepos', input, 'web'))).toBe('not_found');
    expect(await codeOf(call(actor, 'installations.importRepos', input, 'mcp'))).toBe('not_found');
    const res = await SELF.fetch('http://localhost/api/rpc/installations.importRepos', {
      method: 'POST',
      headers: {
        cookie: await cookieOf(actor),
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      body: JSON.stringify(input),
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe('not_found');
    expect(await inTeam(teamId, (db) => db.select().from(repos))).toEqual([]);
  });
});
