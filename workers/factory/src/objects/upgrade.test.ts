// Objects made before generated host migrations (their host and kernel tables from the old DDL,
// Factory's own tables from its pre-baseline migrations) keep their data when the new code
// starts them: migrate() marks the baseline instead of running it.

import { env, runInDurableObject } from 'cloudflare:test';
import type { MigrationSet } from '@nrvo/host';
import {
  LEGACY_HOST_IDENTITY_DDL,
  LEGACY_KERNEL_CHANGES_DDL,
  type SchemaSnapshot,
  schemaSnapshot,
} from '@nrvo/host/testing';
import { describe, expect, it } from 'vitest';
import accountSet from '../../drizzle/account/migrations.js';
import teamSet from '../../drizzle/team/migrations.js';
import { cards, installations, repos } from '../schema.ts';
import { ACCOUNT_BASELINE } from './account.ts';
import { TEAM_BASELINE } from './team.ts';

/** Make `state` look like an object the old code built: pre-baseline migrations + legacy DDL. */
function makeLegacy(state: DurableObjectState, set: MigrationSet, baseline: string, ddl: string[]) {
  const sql = state.storage.sql;
  sql.exec('PRAGMA foreign_keys = OFF');
  for (const { name } of sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%'",
    )
    .toArray())
    sql.exec(`DROP TABLE "${name}"`);
  sql.exec('PRAGMA foreign_keys = ON');
  sql.exec(
    'CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)',
  );
  const base = set.journal.entries.find((e) => e.tag === baseline)!;
  for (const e of set.journal.entries.filter((x) => x.when < base.when)) {
    for (const stmt of set.migrations[`m${e.idx.toString().padStart(4, '0')}`]!.split(
      '--> statement-breakpoint',
    ))
      if (stmt.trim()) sql.exec(stmt);
    sql.exec(`INSERT INTO __drizzle_migrations ("hash", "created_at") VALUES ('', ?)`, e.when);
  }
  for (const d of ddl) sql.exec(d);
}

const lastJournal = (state: DurableObjectState) =>
  Number(
    state.storage.sql
      .exec<{ c: number }>('SELECT max(created_at) AS c FROM __drizzle_migrations')
      .one().c,
  );
const whenOf = (set: MigrationSet, tag: string) =>
  set.journal.entries.find((e) => e.tag === tag)!.when;

let upgraded: SchemaSnapshot | null = null;

describe('upgrading objects made by the old DDL', () => {
  it('an account object made by the old code keeps its users, teams and installations', async () => {
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName('upgrade-account'));
    await runInDurableObject(stub, async (obj, state) => {
      makeLegacy(state, accountSet as MigrationSet, ACCOUNT_BASELINE, [
        LEGACY_HOST_IDENTITY_DDL,
        LEGACY_KERNEL_CHANGES_DDL,
      ]);
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO users (id, email, name, status, created_at) VALUES ('usr_1', 'ada@example.com', 'Ada', 'active', 1)",
      );
      sql.exec("INSERT INTO teams (id, name, created_at) VALUES ('team_1', 'Team', 1)");
      sql.exec(
        "INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ('team_1', 'usr_1', 'owner', 1)",
      );
      await obj.db.insert(installations).values({
        id: '42',
        teamId: 'team_1',
        accountLogin: 'octo',
        accountType: 'Organization',
      });
      await obj.migrate();
      expect(sql.exec('SELECT id, email FROM users').toArray()).toEqual([
        { id: 'usr_1', email: 'ada@example.com' },
      ]);
      expect(await obj.roleIn('usr_1', 'team_1')).toBe('owner');
      expect((await obj.installationsOf('team_1')).map((i) => i.id)).toEqual(['42']);
      expect(lastJournal(state)).toBe(
        Math.max(...(accountSet as MigrationSet).journal.entries.map((e) => e.when)),
      );
      expect(lastJournal(state)).toBeGreaterThanOrEqual(
        whenOf(accountSet as MigrationSet, ACCOUNT_BASELINE),
      );
      upgraded = schemaSnapshot(sql);
    });
  });

  it('a team object made by the old code keeps its cards and change log', async () => {
    const stub = env.TEAM.get(env.TEAM.idFromName('team:upgrade-team'));
    await runInDurableObject(stub, async (obj, state) => {
      makeLegacy(state, teamSet as MigrationSet, TEAM_BASELINE, [LEGACY_KERNEL_CHANGES_DDL]);
      await obj.db
        .insert(repos)
        .values({ id: 'repo_1', githubId: '7', installationId: '42', fullName: 'octo/a' });
      await obj.db.insert(cards).values({
        id: 'card_1',
        teamId: 'upgrade-team',
        repoId: 'repo_1',
        title: 'Do it',
        source: 'web',
      });
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO changes (id, at, seq, via, op, entity, entity_id, kind, summary, team_id) VALUES ('chg_1', 1, 1, 'web', 'cards.create', 'card', 'card_1', 'create', 'Card', 'upgrade-team')",
      );
      await obj.migrate();
      expect(sql.exec('SELECT id, title FROM cards').toArray()).toEqual([
        { id: 'card_1', title: 'Do it' },
      ]);
      expect(sql.exec('SELECT id FROM changes').toArray()).toEqual([{ id: 'chg_1' }]);
      expect(lastJournal(state)).toBeGreaterThanOrEqual(
        whenOf(teamSet as MigrationSet, TEAM_BASELINE),
      );
    });
  });

  it('a fresh account object matches an upgraded one', async () => {
    expect(upgraded).not.toBeNull();
    const fresh = await runInDurableObject(
      env.ACCOUNT.get(env.ACCOUNT.idFromName('fresh-account')),
      (_obj, state) => schemaSnapshot(state.storage.sql),
    );
    expect(fresh).toEqual(upgraded);
  });
});
