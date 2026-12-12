// Claiming a GitHub App installation: the start op, the setup redirect and the checks between.

import { changes } from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db, sqlClient } from './db.ts';
import './app.ts'; // configures the host (sign-up hooks)
import { useGitHub } from './github/api.ts';
import { type FakeGitHub, fakeGitHub } from './github/fake.ts';
import { handleGitHubSetup } from './github/setup.ts';
import './ops/index.ts';
import { installations, installStates, repos } from './schema.ts';
import { call, codeOf, resetDb, signUp } from './test/helpers.ts';

let gh: FakeGitHub;

beforeAll(async () => {
  await resetDb();
});

beforeEach(async () => {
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

const setup = (url: string) => handleGitHubSetup(new Request(url));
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

    const res = await setup(url);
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
    expect(where(await setup((await start(actor, teamId)).url))).toBe('/setup?installed=42');
    expect((await call(actor, 'repos.list', { teamId })).map((r: { id: string }) => r.id)).toEqual([
      'new',
    ]);
  });

  it('refuses a non-admin', async () => {
    const { actor, teamId } = await teamOf('nonadmin@x.io');
    gh.installationRepos.set('42', [{ id: '7', fullName: 'acme/web' }]);
    const res = await setup((await start(actor, teamId)).url);
    expect(where(res)).toBe('/setup?error=not_admin');
    expect(await db.select().from(installations)).toEqual([]);
    expect(await db.select().from(repos).where(eq(repos.installationId, '42'))).toEqual([]);
  });

  it('refuses an expired or reused state', async () => {
    const { actor, teamId } = await teamOf('reuse@x.io');
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    const { url, state } = await start(actor, teamId);
    expect(where(await setup(url))).toBe('/setup?installed=42');
    expect(where(await setup(url))).toBe('/setup?error=expired');

    const again = await start(actor, teamId);
    await db
      .update(installStates)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(installStates.state, again.state));
    expect(where(await setup(again.url))).toBe('/setup?error=expired');
    expect(where(await setup('http://x/github/setup?installation_id=42&code=c&state=nope'))).toBe(
      '/setup?error=expired',
    );
    expect(state).not.toBe(again.state);
  });

  it("cannot steal another team's installation", async () => {
    const a = await teamOf('owner-a@x.io');
    const b = await teamOf('owner-b@x.io');
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    expect(where(await setup((await start(a.actor, a.teamId)).url))).toBe('/setup?installed=42');
    expect(where(await setup((await start(b.actor, b.teamId)).url))).toBe('/setup?error=claimed');
    const [row] = await db.select().from(installations).where(eq(installations.id, '42'));
    expect(row!.teamId).toBe(a.teamId);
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
});
