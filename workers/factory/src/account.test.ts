// Factory's account ops in the Worker: personal teams, tenancy and web-only membership. Every
// test gets fresh Durable Objects (the pool's isolated storage).

import { users } from '@nrvo/host';
import type { Actor } from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { call, codeOf, inAccount, signUp } from './test/helpers.ts';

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
    const input = { teamId: team.id, set: [{ email: 'cy@example.com', role: 'member' }] };
    expect(await codeOf(call(ana, 'teams.members', input, 'mcp'))).toBe('not_found');
    expect(await codeOf(call(ana, 'teams.members', input, 'web'))).toBe('ok');
    expect(await codeOf(call(ana, 'teams.save', { name: 'X' }, 'mcp'))).toBe('not_found');
    const rename = { teamId: team.id, name: 'X' };
    expect(await codeOf(call(ana, 'teams.save', rename, 'mcp'))).toBe('not_found');
    expect(await codeOf(call(ana, 'teams.list', {}, 'mcp'))).toBe('ok');
  });

  it('an invite lets a pending account in only when a superadmin sends it', async () => {
    const ana = await signUp('ana4@example.com');
    const [team] = await call(ana, 'teams.list', {});
    const waiting = async (email: string) => {
      const u = await signUp(email);
      await inAccount((db) =>
        db.update(users).set({ status: 'pending' }).where(eq(users.id, u.user.id)),
      );
      return u.user.id;
    };
    const statusOf = async (id: string) =>
      (
        await inAccount((db) => db.select({ s: users.status }).from(users).where(eq(users.id, id)))
      )[0]!.s;

    const dee = await waiting('dee@example.com');
    await call(ana, 'teams.members', {
      teamId: team.id,
      set: [{ email: 'dee@example.com', role: 'member' }],
    });
    expect(await statusOf(dee)).toBe('pending');

    const root = await signUp('root@example.com');
    await inAccount((db) =>
      db.update(users).set({ isSuperadmin: true }).where(eq(users.id, root.user.id)),
    );
    const su = { ...root, user: { ...root.user, isSuperadmin: true } };
    const eve = await waiting('eve@example.com');
    await call(su, 'teams.members', {
      teamId: team.id,
      set: [{ email: 'eve@example.com', role: 'member' }],
    });
    expect(await statusOf(eve)).toBe('active');
  });
});

/** An owner with a fresh (non-personal) team and helpers to change and read its members. */
async function teamWith(prefix: string) {
  const owner = await signUp(`${prefix}-owner@example.com`);
  const team = await call(owner, 'teams.save', { name: `${prefix} team` });
  const teamId: string = team.id;
  const members = (actor: Actor, set: unknown[]) => call(actor, 'teams.members', { teamId, set });
  const roles = async () => {
    const d = await call(owner, 'teams.get', { teamId });
    return {
      members: Object.fromEntries(
        d.members.map((m: { email: string; role: string }) => [m.email, m.role]),
      ),
      invites: Object.fromEntries(
        d.invites.map((i: { email: string; role: string }) => [i.email, i.role]),
      ),
    };
  };
  return { owner, teamId, members, roles };
}

/** The error a call fails with: its code and message. */
const failure = (p: Promise<unknown>) =>
  p.then(
    () => ({ code: 'ok', message: '' }),
    (e: { code: string; message: string }) => ({ code: e.code, message: e.message }),
  );

describe('teams.save', () => {
  it('creates a team you own, and renames it as owner or admin only', async () => {
    const t = await teamWith('save');
    expect(await call(t.owner, 'teams.list', {})).toContainEqual({
      id: t.teamId,
      name: 'save team',
      role: 'owner',
      personal: false,
    });
    expect(await call(t.owner, 'teams.save', { teamId: t.teamId, name: 'Renamed' })).toEqual({
      id: t.teamId,
      name: 'Renamed',
      role: 'owner',
      personal: false,
    });
    const admin = await signUp('save-admin@example.com');
    const member = await signUp('save-member@example.com');
    await t.members(t.owner, [
      { email: admin.user.email, role: 'admin' },
      { email: member.user.email, role: 'member' },
    ]);
    expect(await call(admin, 'teams.save', { teamId: t.teamId, name: 'By admin' })).toMatchObject({
      name: 'By admin',
      role: 'admin',
    });
    expect(await codeOf(call(member, 'teams.save', { teamId: t.teamId, name: 'No' }))).toBe(
      'forbidden',
    );
    const stranger = await signUp('save-stranger@example.com');
    expect(await codeOf(call(stranger, 'teams.save', { teamId: t.teamId, name: 'No' }))).toBe(
      'not_found',
    );
    expect((await call(t.owner, 'teams.get', { teamId: t.teamId })).name).toBe('By admin');
  });
});

describe('teams.members', () => {
  it('adds people with accounts, invites the rest and returns the team', async () => {
    const t = await teamWith('add');
    const bo = await signUp('add-bo@example.com');
    const detail = await t.members(t.owner, [
      { email: 'ADD-BO@example.com ', role: 'admin' },
      { email: 'add-new@example.com', role: 'member' },
    ]);
    expect(detail).toMatchObject({ id: t.teamId, role: 'owner' });
    expect(await t.roles()).toEqual({
      members: { 'add-owner@example.com': 'owner', [bo.user.email]: 'admin' },
      invites: { 'add-new@example.com': 'member' },
    });
    // Inviting again changes the pending invite's role.
    await t.members(t.owner, [{ email: 'add-new@example.com', role: 'admin' }]);
    expect((await t.roles()).invites).toEqual({ 'add-new@example.com': 'admin' });
  });

  it('applies a mixed set in order: role, removal, add, invite and revoke', async () => {
    const t = await teamWith('mix');
    const [a, b, c] = await Promise.all(
      ['mix-a', 'mix-b', 'mix-c'].map((n) => signUp(`${n}@example.com`)),
    );
    await t.members(t.owner, [
      { email: a!.user.email, role: 'member' },
      { email: b!.user.email, role: 'member' },
      { email: 'mix-gone@example.com', role: 'member' },
    ]);
    const detail = await t.members(t.owner, [
      { userId: a!.user.id, role: 'admin' },
      { userId: b!.user.id, role: null },
      { email: c!.user.email, role: 'member' },
      { email: 'mix-new@example.com', role: 'admin' },
      { email: 'mix-gone@example.com', role: null },
      // A member's email never changes them: c stays a member.
      { email: c!.user.email, role: 'admin' },
    ]);
    expect(detail.members).toHaveLength(3);
    expect(await t.roles()).toEqual({
      members: {
        'mix-owner@example.com': 'owner',
        [a!.user.email]: 'admin',
        [c!.user.email]: 'member',
      },
      invites: { 'mix-new@example.com': 'admin' },
    });
  });

  it('is all or nothing: a refused entry applies none, and the error names it', async () => {
    const t = await teamWith('atomic');
    const a = await signUp('atomic-a@example.com');
    await t.members(t.owner, [{ email: a.user.email, role: 'member' }]);
    const before = await t.roles();
    const refused = await failure(
      t.members(t.owner, [
        { userId: a.user.id, role: 'admin' },
        { email: 'atomic-new@example.com', role: 'member' },
        { userId: t.owner.user.id, role: 'member' },
      ]),
    );
    expect(refused).toEqual({
      code: 'bad_request',
      message: 'set[2]: The owner’s role cannot be changed.',
    });
    expect(await t.roles()).toEqual(before);
    // Not a member: not_found, named too.
    const stranger = await signUp('atomic-stranger@example.com');
    expect(
      await failure(
        t.members(t.owner, [
          { email: 'x@example.com', role: 'member' },
          { userId: stranger.user.id, role: null },
        ]),
      ),
    ).toEqual({ code: 'not_found', message: 'set[1]: Member not found.' });
    // Exactly one of userId and email.
    for (const entry of [
      { role: 'member' },
      { userId: a.user.id, email: a.user.email, role: null },
    ])
      expect(await failure(t.members(t.owner, [entry]))).toEqual({
        code: 'bad_request',
        message: 'set[0]: give exactly one of userId and email.',
      });
    expect(await t.roles()).toEqual(before);
  });

  it('keeps the owner protections and the admin rules', async () => {
    const t = await teamWith('rules');
    const [admin, admin2, member] = await Promise.all(
      ['rules-admin', 'rules-admin2', 'rules-member'].map((n) => signUp(`${n}@example.com`)),
    );
    await t.members(t.owner, [
      { email: admin!.user.email, role: 'admin' },
      { email: admin2!.user.email, role: 'admin' },
      { email: member!.user.email, role: 'member' },
    ]);
    const owner = { userId: t.owner.user.id };
    expect(await failure(t.members(t.owner, [{ ...owner, role: null }]))).toMatchObject({
      code: 'conflict', // the owner's own id with null is leaving
    });
    expect(await failure(t.members(admin!, [{ ...owner, role: null }]))).toEqual({
      code: 'bad_request',
      message: 'set[0]: The owner cannot be removed.',
    });
    expect(await failure(t.members(admin!, [{ ...owner, role: 'member' }]))).toMatchObject({
      code: 'bad_request',
    });
    // An admin changes neither another admin's role nor their membership.
    const other = { userId: admin2!.user.id };
    expect(await codeOf(t.members(admin!, [{ ...other, role: 'member' }]))).toBe('forbidden');
    expect(await codeOf(t.members(admin!, [{ ...other, role: null }]))).toBe('forbidden');
    // A member changes nobody, by id or by email.
    expect(await codeOf(t.members(member!, [{ userId: admin!.user.id, role: 'member' }]))).toBe(
      'forbidden',
    );
    expect(
      await codeOf(t.members(member!, [{ email: 'rules-x@example.com', role: 'member' }])),
    ).toBe('forbidden');
    // An admin changes a member, and themselves.
    expect(await codeOf(t.members(admin!, [{ userId: member!.user.id, role: 'admin' }]))).toBe(
      'ok',
    );
    expect(await codeOf(t.members(admin!, [{ userId: admin!.user.id, role: 'member' }]))).toBe(
      'ok',
    );
    // The owner changes and removes admins.
    expect(await codeOf(t.members(t.owner, [{ ...other, role: null }]))).toBe('ok');
    // Someone outside the team cannot see it.
    const stranger = await signUp('rules-stranger@example.com');
    expect(
      await codeOf(t.members(stranger, [{ email: 'rules-y@example.com', role: 'member' }])),
    ).toBe('not_found');
    expect(await t.roles()).toEqual({
      members: {
        'rules-owner@example.com': 'owner',
        [admin!.user.email]: 'member',
        [member!.user.email]: 'admin',
      },
      invites: {},
    });
  });

  it('leaving is your own userId with null: any member, never the owner', async () => {
    const t = await teamWith('leave');
    const member = await signUp('leave-member@example.com');
    await t.members(t.owner, [{ email: member.user.email, role: 'member' }]);
    expect(
      await call(member, 'teams.members', {
        teamId: t.teamId,
        set: [{ userId: member.user.id, role: null }],
      }),
    ).toBeNull();
    expect(await codeOf(call(member, 'teams.get', { teamId: t.teamId }))).toBe('not_found');
    expect(await failure(t.members(t.owner, [{ userId: t.owner.user.id, role: null }]))).toEqual({
      code: 'conflict',
      message: 'set[0]: The owner cannot leave the team.',
    });
    // Not a member any more: there is nothing to leave.
    expect(
      await codeOf(
        call(member, 'teams.members', {
          teamId: t.teamId,
          set: [{ userId: member.user.id, role: null }],
        }),
      ),
    ).toBe('not_found');
    expect(Object.keys((await t.roles()).members)).toEqual(['leave-owner@example.com']);
  });

  it('revokes a pending invite by email with null', async () => {
    const t = await teamWith('revoke');
    await t.members(t.owner, [
      { email: 'revoke-a@example.com', role: 'member' },
      { email: 'revoke-b@example.com', role: 'admin' },
    ]);
    const detail = await t.members(t.owner, [{ email: 'Revoke-A@example.com', role: null }]);
    expect(detail.invites).toEqual([
      { email: 'revoke-b@example.com', role: 'admin', invitedAt: expect.any(String) },
    ]);
    // Revoking an address with no invite changes nothing.
    expect(
      await codeOf(t.members(t.owner, [{ email: 'revoke-none@example.com', role: null }])),
    ).toBe('ok');
    expect((await t.roles()).invites).toEqual({ 'revoke-b@example.com': 'admin' });
  });

  it('an email never changes a member: a stale cancel or an invite of an admin does nothing', async () => {
    const t = await teamWith('stale');
    const admin = await signUp('stale-admin@example.com');
    await t.members(t.owner, [
      { email: admin.user.email, role: 'admin' },
      { email: 'stale-joiner@example.com', role: 'member' },
    ]);
    // The invitee signs up and is (or is then made) a member; the admin's page still shows the invite.
    const joiner = await signUp('stale-joiner@example.com');
    await t.members(t.owner, [{ email: joiner.user.email, role: 'member' }]);
    expect((await t.roles()).members[joiner.user.email]).toBe('member');
    // "Cancel invite" on the stale row: they stay a member.
    await t.members(admin, [{ email: joiner.user.email, role: null }]);
    // Inviting an existing admin as a member leaves their role.
    await t.members(t.owner, [{ email: admin.user.email, role: 'member' }]);
    // Your own email with null is not leaving.
    await t.members(admin, [{ email: admin.user.email, role: null }]);
    expect(await t.roles()).toEqual({
      members: {
        'stale-owner@example.com': 'owner',
        [admin.user.email]: 'admin',
        [joiner.user.email]: 'member',
      },
      invites: {},
    });
  });

  it('applies duplicate entries for one person in order', async () => {
    const t = await teamWith('dup');
    const [a, k] = await Promise.all(['dup-a', 'dup-k'].map((n) => signUp(`${n}@example.com`)));
    await t.members(t.owner, [{ email: a!.user.email, role: 'member' }]);
    await t.members(t.owner, [
      // By id, then by email: the email entry does nothing to a member, so a is admin.
      { userId: a!.user.id, role: 'admin' },
      { email: a!.user.email, role: 'member' },
      // A known account added then "uninvited": the add made them a member, which null by email
      // leaves alone.
      { email: k!.user.email, role: 'member' },
      { email: k!.user.email, role: null },
      // An unknown address invited then uninvited: no invite is left.
      { email: 'dup-new@example.com', role: 'admin' },
      { email: 'dup-new@example.com', role: null },
    ]);
    expect(await t.roles()).toEqual({
      members: {
        'dup-owner@example.com': 'owner',
        [a!.user.email]: 'admin',
        [k!.user.email]: 'member',
      },
      invites: {},
    });
  });

  it('an admin who demotes themselves cannot then change a member; nothing applies', async () => {
    const t = await teamWith('demote');
    const [admin, member] = await Promise.all(
      ['demote-admin', 'demote-member'].map((n) => signUp(`${n}@example.com`)),
    );
    await t.members(t.owner, [
      { email: admin!.user.email, role: 'admin' },
      { email: member!.user.email, role: 'member' },
    ]);
    const before = await t.roles();
    expect(
      await failure(
        t.members(admin!, [
          { userId: admin!.user.id, role: 'member' },
          { userId: member!.user.id, role: 'admin' },
        ]),
      ),
    ).toEqual({ code: 'forbidden', message: 'set[1]: This needs the admin role.' });
    expect(await t.roles()).toEqual(before);
  });

  it('a superadmin who is not a member manages the team and sees it as admin', async () => {
    const t = await teamWith('su');
    const root = await signUp('su-root@example.com');
    await inAccount((db) =>
      db.update(users).set({ isSuperadmin: true }).where(eq(users.id, root.user.id)),
    );
    const su = { ...root, user: { ...root.user, isSuperadmin: true } };
    const detail = await call(su, 'teams.members', {
      teamId: t.teamId,
      set: [{ email: 'su-new@example.com', role: 'member' }],
    });
    expect(detail).toMatchObject({ id: t.teamId, role: 'admin' });
    expect(detail.invites).toEqual([
      { email: 'su-new@example.com', role: 'member', invitedAt: expect.any(String) },
    ]);
    expect(detail.members.map((m: { userId: string }) => m.userId)).not.toContain(root.user.id);
  });
});
