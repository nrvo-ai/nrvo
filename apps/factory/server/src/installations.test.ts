// Claiming a GitHub App installation: the start op, the setup redirect and the checks between.

import { createAuthSession } from '@nrvo/host';
import { badRequest, changes, teamMembers, unavailable } from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, sqlClient } from './db.ts';
import { allowlist, env } from './env.ts';
import './app.ts'; // configures the host (sign-up hooks)
import { useGitHub } from './github/api.ts';
import { type FakeGitHub, fakeGitHub } from './github/fake.ts';
import { clearProtectionCache } from './github/protection.ts';
import { handleGitHubSetup } from './github/setup.ts';
import './ops/index.ts';
import { installations, installStates, repos } from './schema.ts';
import { call, codeOf, resetDb, signUp } from './test/helpers.ts';

let gh: FakeGitHub;
const cookieOf = async (actor: { user: { id: string } }) =>
  `factory_session=${await createAuthSession(actor.user.id)}`;

beforeAll(async () => {
  env.github.appSlug = 'factory-test';
  await resetDb();
});

beforeEach(async () => {
  clearProtectionCache();
  gh = fakeGitHub();
  useGitHub(gh);
  await db.delete(installations);
  await db.delete(installStates);
});

afterAll(async () => {
  await sqlClient.end();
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
const setup = async (url: string, who?: { user: { id: string } }) =>
  handleGitHubSetup(new Request(url, { headers: who ? { cookie: await cookieOf(who) } : {} }));
const where = (r: Response) => r.headers.get('location');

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
    const [row] = await db.select().from(installations).where(eq(installations.id, '42'));
    expect(row).toMatchObject({ teamId, accountLogin: 'acme', claimedBy: actor.user.id });
    expect(await call(actor, 'repos.list', { teamId })).toEqual([
      { id: '7', installationId: '42', fullName: 'acme/web' },
    ]);
    expect(await call(actor, 'installations.list', { teamId })).toHaveLength(1);
    const logged = await db.select().from(changes).where(eq(changes.entityId, '42'));
    expect(logged).toMatchObject([{ actorId: actor.user.id, via: 'web', teamId }]);
  });

  it('claims an installation the webhook already stored unclaimed, and replaces a recreated repo', async () => {
    const { actor, teamId } = await teamOf('webhook-first@x.io');
    await db
      .insert(installations)
      .values({ id: '42', teamId: null, accountLogin: 'acme', accountType: 'Organization' });
    await db.insert(repos).values({ id: 'old', installationId: '42', fullName: 'acme/web' });
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    gh.installationRepos.set('42', [{ id: 'new', fullName: 'acme/web' }]);
    expect(where(await setup((await start(actor, teamId)).url, actor))).toBe('/setup?installed=42');
    expect((await call(actor, 'repos.list', { teamId })).map((r: { id: string }) => r.id)).toEqual([
      'new',
    ]);
  });

  it('refuses an installation on an account off FACTORY_GITHUB_ACCOUNTS', async () => {
    const saved = env.allow.accounts;
    try {
      const { actor, teamId } = await teamOf('offlist@x.io');
      gh.userToken = 'tok';
      gh.admins.add('tok:42');
      gh.installationRepos.set('42', [{ id: '7', fullName: 'acme/web' }]);
      env.allow.accounts = ['nrvo-ai'];
      expect(where(await setup((await start(actor, teamId)).url, actor))).toBe(
        '/setup?error=account',
      );
      expect(await db.select().from(installations)).toEqual([]);
      expect(await db.select().from(repos).where(eq(repos.installationId, '42'))).toEqual([]);
      env.allow.accounts = allowlist('FACTORY_GITHUB_ACCOUNTS', 'ACME', true);
      expect(where(await setup((await start(actor, teamId)).url, actor))).toBe(
        '/setup?installed=42',
      );
    } finally {
      env.allow.accounts = saved;
    }
  });

  it('refuses a non-admin', async () => {
    const { actor, teamId } = await teamOf('nonadmin@x.io');
    gh.installationRepos.set('42', [{ id: '7', fullName: 'acme/web' }]);
    const res = await setup((await start(actor, teamId)).url, actor);
    expect(where(res)).toBe('/setup?error=not_admin');
    expect(await db.select().from(installations)).toEqual([]);
    expect(await db.select().from(repos).where(eq(repos.installationId, '42'))).toEqual([]);
  });

  it('refuses an expired or reused state', async () => {
    const { actor, teamId } = await teamOf('reuse@x.io');
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    const { url, state } = await start(actor, teamId);
    expect(where(await setup(url, actor))).toBe('/setup?installed=42');
    expect(where(await setup(url, actor))).toBe('/setup?error=expired');

    const again = await start(actor, teamId);
    await db
      .update(installStates)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(installStates.state, again.state));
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
    const [row] = await db.select().from(installations).where(eq(installations.id, '42'));
    expect(row!.teamId).toBe(a.teamId);
  });

  it('repos.protection reports each repo, and only to the team', async () => {
    const a = await teamOf('prot-a@x.io');
    const b = await teamOf('prot-b@x.io');
    await db.insert(installations).values({
      id: '42',
      teamId: a.teamId,
      accountLogin: 'acme',
      accountType: 'Organization',
      claimedBy: a.actor.user.id,
    });
    await db.insert(repos).values([
      { id: '7', installationId: '42', fullName: 'acme/api' },
      { id: '8', installationId: '42', fullName: 'acme/web' },
      { id: '9', installationId: '42', fullName: 'acme/www' },
    ]);
    gh.protection.set('acme/web', { protected: false, reason: 'no approval rule' });
    gh.protection.set('acme/www', { protected: false, unknown: true, reason: 'GitHub: rules' });
    expect(await call(a.actor, 'repos.protection', { teamId: a.teamId })).toEqual([
      { repoId: '7', protected: true, unknown: false, reason: null },
      { repoId: '8', protected: false, unknown: false, reason: 'no approval rule' },
      { repoId: '9', protected: false, unknown: true, reason: 'GitHub: rules' },
    ]);
    expect(await codeOf(call(b.actor, 'repos.protection', { teamId: a.teamId }))).toBe('not_found');
  });

  it('needs the admin role to start and the team to list', async () => {
    const a = await teamOf('start-a@x.io');
    const b = await teamOf('start-b@x.io');
    expect(await codeOf(call(b.actor, 'installations.start', { teamId: a.teamId }))).toBe(
      'not_found',
    );
    expect(await codeOf(call(b.actor, 'repos.list', { teamId: a.teamId }))).toBe('not_found');
    expect(
      await codeOf(call(a.actor, 'installations.start', { teamId: a.teamId }, 'mcp')),
    ).not.toBe('ok');
  });

  it('only the signed-in installer, still an admin, can finish the claim', async () => {
    const a = await teamOf('csrf-a@x.io');
    const stranger = await teamOf('csrf-victim@x.io');
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    const nothing = async () => {
      expect(await db.select().from(installations)).toEqual([]);
      expect(await db.select().from(installStates)).toEqual([]);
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
    await db
      .insert(teamMembers)
      .values({ teamId: owner.teamId, userId: member.user.id, role: 'admin' });
    const { url } = await start(member, owner.teamId);
    await db
      .update(teamMembers)
      .set({ role: 'member' })
      .where(eq(teamMembers.userId, member.user.id));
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
    expect(await db.select().from(installations)).toEqual([]);
    log.mockRestore();
  });

  it('refuses to start without a configured app slug', async () => {
    const { actor, teamId } = await teamOf('noslug@x.io');
    env.github.appSlug = null;
    try {
      expect(await codeOf(call(actor, 'installations.start', { teamId }))).toBe('unavailable');
    } finally {
      env.github.appSlug = 'factory-test';
    }
  });
});
