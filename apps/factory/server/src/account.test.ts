// Factory's account ops against real Postgres: personal teams, tenancy and web-only membership.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sqlClient } from './db.ts';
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
});
