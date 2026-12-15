// Study's own ops on Workers: account and teams, spaces (in the account's index and in their own
// objects), the change log and jobs. Each test runs on fresh Durable Objects.

import { runInDurableObject } from 'cloudflare:test';
import { teamMembers, teams } from '@nrvo/host';
import type { Actor } from '@nrvo/kernel';
import { describe, expect, it } from 'vitest';
import { account, call, codeOf, signUp } from './test/helpers.ts';

/** A shared team owned by `owner`, with `others` as members of the given roles. */
async function sharedTeam(
  owner: Actor,
  others: [Actor, 'admin' | 'member'][],
  id = 'team_shared',
): Promise<string> {
  await runInDurableObject(account(), async (obj) => {
    await obj.db.insert(teams).values({ id, name: 'Shared' });
    await obj.db.insert(teamMembers).values({ teamId: id, userId: owner.user.id, role: 'owner' });
    for (const [who, role] of others)
      await obj.db.insert(teamMembers).values({ teamId: id, userId: who.user.id, role });
  });
  return id;
}

const SPACE_KEYS = [
  'access',
  'code',
  'createdAt',
  'description',
  'exportAuthor',
  'exportInstallationId',
  'exportLicense',
  'exportPluginName',
  'exportRepo',
  'id',
  'kind',
  'name',
  'proposedSources',
  'teamId',
  'topicMap',
];

describe('account', () => {
  it('me.get names the personal team', async () => {
    const ana = await signUp('ana@study.test');
    const me = await call(ana, 'me.get', {});
    const [team] = await call(ana, 'teams.list', {});
    expect(team).toMatchObject({ role: 'owner', personal: true });
    expect(me).toMatchObject({ user: { email: 'ana@study.test' }, personalTeamId: team.id });
  });
});

describe('spaces', () => {
  it('spaces.create makes a space in the personal team and lists it', async () => {
    const ana = await signUp('ana@study.test');
    const made = await call(ana, 'spaces.create', {
      name: 'Claude Code Dev',
      topicMap: ['Hooks'],
    });
    expect(Object.keys(made).sort()).toEqual(SPACE_KEYS);
    expect(made).toMatchObject({
      name: 'Claude Code Dev',
      code: 'CCD',
      kind: 'topic',
      topicMap: ['Hooks'],
      proposedSources: [],
      access: 'manage',
      exportRepo: null,
    });
    expect(made.id).toMatch(/^spc_/);
    expect(await call(ana, 'spaces.list', {})).toEqual([made]);
    expect(await call(ana, 'spaces.get', { spaceId: made.id })).toEqual(made);
  });

  it('a create whose space failed to start is completed by a retry', async () => {
    const ana = await signUp('ana@study.test');
    await runInDurableObject(account(), (obj) => {
      obj.faults.failNextSpaceInit = true;
    });
    const input = { name: 'Retry', code: 'RETRY' };
    expect(await codeOf(call(ana, 'spaces.create', input))).toBe('unavailable');
    expect(await call(ana, 'spaces.list', {})).toEqual([]);
    const made = await call(ana, 'spaces.create', input);
    expect(made).toMatchObject({ name: 'Retry', code: 'RETRY' });
    expect(await call(ana, 'spaces.list', {})).toEqual([made]);
  });

  it('duplicate code conflicts', async () => {
    const ana = await signUp('ana@study.test');
    await call(ana, 'spaces.create', { name: 'One', code: 'DUP' });
    expect(await codeOf(call(ana, 'spaces.create', { name: 'Two', code: 'DUP' }))).toBe('conflict');
    // Racing creates of one code: one space, one conflict.
    const results = await Promise.allSettled([
      call(ana, 'spaces.create', { name: 'A', code: 'RACE' }),
      call(ana, 'spaces.create', { name: 'B', code: 'RACE' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason.code).toBe('conflict');
    const codes = (await call(ana, 'spaces.list', {})).map((s: { code: string }) => s.code);
    expect(codes.sort()).toEqual(['DUP', 'RACE']);
  });

  it('a create whose index report failed still holds its code', async () => {
    const ana = await signUp('ana@study.test');
    const bo = await signUp('bo@study.test');
    const teamId = await sharedTeam(ana, [[bo, 'member']], 'team_hold');
    // The new space's first report to the index (its outbox delivery) fails.
    await runInDurableObject(account(), (obj) => {
      obj.faults.failNextIndexUpsert = true;
    });
    const first = await call(ana, 'spaces.create', { teamId, name: 'First', code: 'HOLD' });
    expect(await codeOf(call(bo, 'spaces.create', { teamId, name: 'Other', code: 'HOLD' }))).toBe(
      'conflict',
    );
    expect(await call(bo, 'spaces.list', { teamId })).toEqual([{ ...first, access: 'write' }]);
  });

  it("another team's space is not found", async () => {
    const ana = await signUp('ana@study.test');
    const bo = await signUp('bo@study.test');
    const space = await call(ana, 'spaces.create', { name: 'Private' });
    expect(await codeOf(call(bo, 'spaces.get', { spaceId: space.id }))).toBe('not_found');
    expect(await codeOf(call(bo, 'changes.list', { spaceId: space.id }))).toBe('not_found');
    expect(await codeOf(call(bo, 'spaces.get', { spaceId: 'spc_nope' }))).toBe('not_found');
    expect(await call(bo, 'spaces.list', {})).toEqual([]);
  });

  it('a member writes, only owners and admins manage', async () => {
    const ana = await signUp('ana@study.test');
    const mo = await signUp('mo@study.test');
    const al = await signUp('al@study.test');
    const teamId = await sharedTeam(ana, [
      [mo, 'member'],
      [al, 'admin'],
    ]);
    const space = await call(ana, 'spaces.create', { teamId, name: 'Shared space' });
    expect((await call(mo, 'spaces.get', { spaceId: space.id })).access).toBe('write');
    expect(await codeOf(call(mo, 'spaces.update', { spaceId: space.id, name: 'X' }))).toBe(
      'forbidden',
    );
    expect(
      (await call(al, 'spaces.update', { spaceId: space.id, description: 'by admin' })).description,
    ).toBe('by admin');
    // A member may create in the team.
    expect((await call(mo, 'spaces.create', { teamId, name: 'Mo space' })).access).toBe('write');
  });

  it('rename reaches the index', async () => {
    const ana = await signUp('ana@study.test');
    const space = await call(ana, 'spaces.create', { name: 'Old name' });
    await call(ana, 'spaces.update', { spaceId: space.id, name: 'New name' });
    const [listed] = await call(ana, 'spaces.list', {});
    expect(listed).toMatchObject({ id: space.id, name: 'New name' });
  });

  it('web-only ops are not on MCP', async () => {
    const ana = await signUp('ana@study.test', 'mcp');
    const space = await call(ana, 'spaces.create', { name: 'Agent space' }, 'mcp');
    expect(await codeOf(call(ana, 'spaces.update', { spaceId: space.id, name: 'X' }, 'mcp'))).toBe(
      'not_found',
    );
    expect(await codeOf(call(ana, 'tokens.create', { name: 'x' }, 'mcp'))).toBe('not_found');
  });

  it('spaces.proposeSource stores the proposal for a person', async () => {
    const ana = await signUp('ana@study.test', 'mcp');
    const space = await call(ana, 'spaces.create', { name: 'Sources' }, 'mcp');
    const entry = {
      spaceId: space.id,
      kind: 'domain',
      value: 'docs.anthropic.com',
      trust: 'primary',
      notes: 'The vendor docs.',
    };
    const out = await call(ana, 'spaces.proposeSource', entry, 'mcp');
    expect(out.proposedSources).toEqual([
      {
        kind: 'domain',
        value: 'docs.anthropic.com',
        trust: 'primary',
        notes: 'The vendor docs.',
        proposedBy: 'Test Agent',
      },
    ]);
    // The same proposal again changes nothing.
    expect(
      (await call(ana, 'spaces.proposeSource', { ...entry, value: 'DOCS.anthropic.com' }, 'mcp'))
        .proposedSources,
    ).toHaveLength(1);
    const [listed] = await call(ana, 'spaces.list', {}, 'mcp');
    expect(listed.proposedSources).toHaveLength(1);
  });
});

describe('changes and jobs', () => {
  it('changes.list and changes.revert undo an update', async () => {
    const ana = await signUp('ana@study.test');
    const space = await call(ana, 'spaces.create', { name: 'Before' });
    await call(ana, 'spaces.update', { spaceId: space.id, name: 'After' });
    const list = await call(ana, 'changes.list', { spaceId: space.id });
    expect(list.map((c: { kind: string }) => c.kind)).toEqual(['update', 'create']);
    expect(list[0]).toMatchObject({ entity: 'space', actorName: 'ana', via: 'web' });
    await call(ana, 'changes.revert', { changeId: list[0].id });
    expect((await call(ana, 'spaces.get', { spaceId: space.id })).name).toBe('Before');
    const [listed] = await call(ana, 'spaces.list', {});
    expect(listed.name).toBe('Before');
    // A change id naming another space's object is not found.
    expect(await codeOf(call(ana, 'changes.revert', { changeId: 'chg_x' }))).toBe('not_found');
  });

  it('jobs.list returns at once when nothing is pending', async () => {
    const ana = await signUp('ana@study.test');
    const space = await call(ana, 'spaces.create', { name: 'Jobs' });
    const started = Date.now();
    expect(
      await call(ana, 'jobs.list', {
        spaceId: space.id,
        status: ['queued', 'running'],
        waitSec: 55,
      }),
    ).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('capabilities', () => {
  it('reports documents and the wiki ported, recordings and exports not yet', async () => {
    const { SELF } = await import('cloudflare:test');
    const res = await SELF.fetch('http://localhost/api/capabilities');
    const { data } = (await res.json()) as { data: { ported: Record<string, boolean> } };
    expect(data.ported).toEqual({ documents: true, wiki: true, recordings: false, exports: false });
  });
});
