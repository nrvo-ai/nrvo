// dev.seed: a demo board on a dev server only (DEV_LOGIN=1, not production), for a superadmin;
// a second run adds nothing.

import { mcpTools } from '@nrvo/host';
import { afterEach, describe, expect, it } from 'vitest';
import { SEED_CARDS, SEED_TEAM } from './ops/dev.ts';
import { installations, leads, messages } from './schema.ts';
import { call, codeOf, inAccount, inTeam, setAccountSetting, signUp } from './test/helpers.ts';

// The harness's first account is the bootstrap superadmin (test/helpers.ts).
const superadmin = () => signUp('first@factory.test');

afterEach(async () => {
  await setAccountSetting('DEV_LOGIN', '0');
  await setAccountSetting('NODE_ENV', null);
});

describe('dev.seed', () => {
  it('fills the board once, however often it runs', async () => {
    await setAccountSetting('DEV_LOGIN', '1');
    const admin = await superadmin();
    const first = await call(admin, 'dev.seed', {});
    const second = await call(admin, 'dev.seed', {});
    expect(second).toEqual(first);

    const teams = await call(admin, 'teams.list', {});
    expect(teams.filter((t: { name: string }) => t.name === SEED_TEAM)).toEqual([
      { id: first.teamId, name: SEED_TEAM, role: 'owner', personal: false },
    ]);
    const board = await call(admin, 'cards.list', { teamId: first.teamId });
    expect(board.map((c: { lane: string }) => c.lane).sort()).toEqual(
      SEED_CARDS.map((c) => c.lane).sort(),
    );
    expect(JSON.stringify(board)).toContain('lead:csv-export');
    expect(await inTeam(first.teamId, (db) => db.select().from(leads))).toHaveLength(2);
    expect(await inTeam(first.teamId, (db) => db.select().from(messages))).toEqual([]);
    const installs = await inAccount((db) => db.select().from(installations));
    expect(installs.map((i) => i.teamId)).toEqual([first.teamId]);
  });

  it('is refused when DEV_LOGIN is off, in production, and to anyone but a superadmin', async () => {
    const admin = await superadmin();
    expect(await codeOf(call(admin, 'dev.seed', {}))).toBe('not_found');
    await setAccountSetting('DEV_LOGIN', '1');
    // Production needs the lockdown lists (every request fails without them).
    await setAccountSetting('FACTORY_GITHUB_ACCOUNTS', '*');
    await setAccountSetting('FACTORY_GITHUB_USERS', '*');
    await setAccountSetting('NODE_ENV', 'production');
    expect(await codeOf(call(admin, 'dev.seed', {}))).toBe('not_found');
    await setAccountSetting('NODE_ENV', null);
    await setAccountSetting('FACTORY_GITHUB_ACCOUNTS', null);
    await setAccountSetting('FACTORY_GITHUB_USERS', null);
    const someone = await signUp('someone@x.io');
    expect(await codeOf(call(someone, 'dev.seed', {}))).toBe('forbidden');
    // Never for agents, and the team half is no client's.
    expect(await codeOf(call(admin, 'dev.seed', {}, 'mcp'))).toBe('not_found');
    expect(await codeOf(call(admin, 'dev.seedBoard', { teamId: 'x', installationId: 'y' }))).toBe(
      'not_found',
    );
    expect(mcpTools().tools.map((t) => t.name)).not.toContain('dev_seed');
  });
});
