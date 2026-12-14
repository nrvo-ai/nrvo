// Factory's account ops against real Postgres: personal teams, tenancy and web-only membership.

import { users } from '@nrvo/kernel-pg';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, sqlClient } from './db.ts';
import './app.ts'; // configures the host (sign-up hooks)
import './ops/index.ts';
import { call, codeOf, resetDb, signUp } from './test/helpers.ts';

beforeAll(async () => {
  await resetDb();
});

afterAll(async () => {
  await sqlClient.end();
});

describe('accounts and teams', () => {
  it('gives a new account a personal team it owns', async () => {
    const ana = await signUp('ana@example.com');
    const teams = await call(ana, 'teams.list', {});
    expect(teams).toHaveLength(1);
    expect(teams[0]).toMatchObject({ role: 'owner', personal: true });
    const me = await call(ana, 'me.get', {});
    expect(me.personalTeamId).toBe(teams[0].id);
  });

  it('keeps teams apart', async () => {
    const ana = await signUp('ana2@example.com');
    const bo = await signUp('bo@example.com');
    const [team] = await call(ana, 'teams.list', {});
    expect(await codeOf(call(bo, 'teams.get', { teamId: team.id }))).toBe('not_found');
    expect((await call(ana, 'teams.get', { teamId: team.id })).members).toHaveLength(1);
  });

  it('membership ops are web-only', async () => {
    const ana = await signUp('ana3@example.com');
    const [team] = await call(ana, 'teams.list', {});
    const input = { teamId: team.id, email: 'cy@example.com', role: 'member' };
    expect(await codeOf(call(ana, 'teams.invite', input, 'mcp'))).toBe('not_found');
    expect(await codeOf(call(ana, 'teams.invite', input, 'web'))).toBe('ok');
    expect(await codeOf(call(ana, 'teams.list', {}, 'mcp'))).toBe('ok');
  });

  it('an invite lets a pending account in only when a superadmin sends it', async () => {
    const ana = await signUp('ana4@example.com');
    const [team] = await call(ana, 'teams.list', {});
    const waiting = async (email: string) => {
      const u = await signUp(email);
      await db.update(users).set({ status: 'pending' }).where(eq(users.id, u.user.id));
      return u.user.id;
    };
    const statusOf = async (id: string) =>
      (await db.select({ s: users.status }).from(users).where(eq(users.id, id)))[0]!.s;

    const dee = await waiting('dee@example.com');
    await call(ana, 'teams.invite', { teamId: team.id, email: 'dee@example.com', role: 'member' });
    expect(await statusOf(dee)).toBe('pending');

    const root = await signUp('root@example.com');
    await db.update(users).set({ isSuperadmin: true }).where(eq(users.id, root.user.id));
    const su = { ...root, user: { ...root.user, isSuperadmin: true } };
    const eve = await waiting('eve@example.com');
    await call(su, 'teams.invite', { teamId: team.id, email: 'eve@example.com', role: 'member' });
    expect(await statusOf(eve)).toBe('active');
  });
});
