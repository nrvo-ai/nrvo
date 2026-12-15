// Each object applies its own migration set on start: Study's account tables beside the host's,
// a space's tables in a space object, and never the other side's.

import { runInDurableObject } from 'cloudflare:test';
import { teamMembers, teams } from '@nrvo/host';
import { describe, expect, it } from 'vitest';
import { account, call, codeOf, signUp, spaceObject, teamObject } from '../test/helpers.ts';

const tablesOf = (state: DurableObjectState) =>
  state.storage.sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .toArray()
    .map((r) => r.name);

describe('migrations', () => {
  it("the account object has the host tables and Study's account tables only", async () => {
    const tables = await runInDurableObject(account(), (_obj, state) => tablesOf(state));
    expect(tables).toEqual(
      expect.arrayContaining(['users', 'teams', 'changes', 'personal_teams', 'spaces_index']),
    );
    expect(tables).not.toContain('spaces');
    expect(tables).not.toContain('outbox');
  });

  it('a space object has the space tables only', async () => {
    const tables = await runInDurableObject(spaceObject('spc_a'), (_obj, state) => tablesOf(state));
    expect(tables).toEqual(expect.arrayContaining(['spaces', 'jobs', 'changes', 'outbox']));
    expect(tables).not.toContain('users');
  });

  it('space and team objects have the wiki tables, its FTS table and the team index tables', async () => {
    const wiki = ['wiki_pages', 'wiki_revisions', 'wiki_links', 'wiki_claims', 'wiki_pages_fts'];
    const space = await runInDurableObject(spaceObject('spc_a'), (_obj, state) => tablesOf(state));
    expect(space).toEqual(expect.arrayContaining(wiki));
    const team = await runInDurableObject(teamObject('team_a'), (_obj, state) => tablesOf(state));
    expect(team).toEqual(
      expect.arrayContaining([
        ...wiki,
        'wiki_index_pages',
        'wiki_index_links',
        'changes',
        'outbox',
      ]),
    );
    expect(team).not.toContain('spaces');
    expect(team).not.toContain('users');
  });
});

describe('the team object', () => {
  it('a team member reaches the team wiki; a stranger gets not_found', async () => {
    const ana = await signUp('ana@study.test');
    const stranger = await signUp('stranger@study.test');
    const teamId = 'team_wiki';
    await runInDurableObject(account(), async (obj) => {
      await obj.db.insert(teams).values({ id: teamId, name: 'Wiki' });
      await obj.db.insert(teamMembers).values({ teamId, userId: ana.user.id, role: 'member' });
    });
    expect(await call(ana, 'wiki.list', { teamId })).toMatchObject({ pages: [], total: 0 });
    expect(await codeOf(call(stranger, 'wiki.list', { teamId }))).toBe('not_found');
  });

  it('an agent reaches the team wiki over MCP; a space id works as showId', async () => {
    const ana = await signUp('ana@study.test');
    const teamId = 'team_wiki';
    await runInDurableObject(account(), async (obj) => {
      await obj.db.insert(teams).values({ id: teamId, name: 'Wiki' });
      await obj.db.insert(teamMembers).values({ teamId, userId: ana.user.id, role: 'owner' });
    });
    const agent = { ...ana, via: 'mcp' as const, clientName: 'Test Agent' };
    expect(await call(agent, 'wiki.list', { teamId }, 'mcp')).toMatchObject({ pages: [] });
    const space = await call(ana, 'spaces.create', { teamId, name: 'S' });
    expect(await call(agent, 'wiki.list', { spaceId: space.id }, 'mcp')).toMatchObject({
      pages: [],
    });
  });
});
