// Each object applies its own migration set on start: Factory's account-side tables beside the
// host's, team-side tables in a team object, and never the other side's.

import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { account, teamObject } from '../test/helpers.ts';

const tablesOf = (state: DurableObjectState) =>
  state.storage.sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .toArray()
    .map((r) => r.name);

describe('migrations', () => {
  it('the account object has the host tables and Factory account tables only', async () => {
    const tables = await runInDurableObject(account(), (_obj, state) => tablesOf(state));
    expect(tables).toEqual(
      expect.arrayContaining([
        'users',
        'teams',
        'team_members',
        'changes',
        'personal_teams',
        'installations',
        'install_states',
        'webhook_deliveries',
      ]),
    );
    expect(tables).not.toContain('cards');
  });

  it('a team object has the team tables and its change log only', async () => {
    const tables = await runInDurableObject(teamObject('team_a'), (_obj, state) => tablesOf(state));
    expect(tables).toEqual(
      expect.arrayContaining([
        'changes',
        'repos',
        'orchestrators',
        'cards',
        'leads',
        'messages',
        'issue_links',
        'pulls',
      ]),
    );
    expect(tables).not.toContain('users');
    expect(tables).not.toContain('personal_teams');
  });
});
