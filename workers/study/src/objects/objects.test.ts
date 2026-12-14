// Each object applies its own migration set on start: Study's account tables beside the host's,
// a space's tables in a space object, and never the other side's.

import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { account, spaceObject } from '../test/helpers.ts';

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
});
