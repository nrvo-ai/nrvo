// migrateWithBaseline on objects made by the old DDL, fresh objects and objects behind on their
// own migrations. Each test uses its own object of the team namespace and wipes it first.

import { env, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it } from 'vitest';
import { type MigrationSet, migrateWithBaseline } from '../src/index.ts';
import { LEGACY_HOST_IDENTITY_DDL, LEGACY_KERNEL_CHANGES_DDL } from '../src/testing.ts';
import accountSet from './drizzle/account/migrations.js';

const baselineSql = (accountSet as MigrationSet).migrations.m0000!;

const SET: MigrationSet = {
  journal: {
    entries: [
      { idx: 0, when: 1, tag: '0000_app', breakpoints: true },
      { idx: 1, when: 2, tag: '0001_baseline', breakpoints: true },
      { idx: 2, when: 3, tag: '0002_after', breakpoints: true },
    ],
  },
  migrations: {
    m0000: 'CREATE TABLE app_things (id text PRIMARY KEY)',
    m0001: baselineSql,
    m0002: 'ALTER TABLE users ADD COLUMN nickname text',
  },
};

let n = 0;
/** Run `fn` in a fresh object whose database has been emptied. */
function inEmptyObject<T>(fn: (state: DurableObjectState) => Promise<T>): Promise<T> {
  const stub = env.TEAM.get(env.TEAM.idFromName(`migrate-${n++}-${Math.random()}`));
  return runInDurableObject(stub, async (_obj, state) => {
    const sql = state.storage.sql;
    sql.exec('PRAGMA foreign_keys = OFF');
    for (const { name } of sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%'",
      )
      .toArray())
      sql.exec(`DROP TABLE "${name}"`);
    sql.exec('PRAGMA foreign_keys = ON');
    return fn(state);
  });
}

const tables = (sql: SqlStorage) =>
  sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .toArray()
    .map((t) => t.name);
const journal = (sql: SqlStorage) =>
  sql
    .exec<{ c: number }>('SELECT created_at AS c FROM __drizzle_migrations ORDER BY created_at')
    .toArray()
    .map((r) => Number(r.c));
const hasColumn = (sql: SqlStorage, table: string, col: string) =>
  sql.exec(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`, col).toArray().length > 0;

/** The old code's object: app migration 0000 applied and journaled, then the legacy DDL. */
function legacy(sql: SqlStorage, opts: { journaled: boolean }) {
  if (opts.journaled) {
    sql.exec(SET.migrations.m0000!);
    sql.exec(
      'CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)',
    );
    sql.exec(`INSERT INTO __drizzle_migrations ("hash", "created_at") VALUES ('', 1)`);
  }
  sql.exec(LEGACY_HOST_IDENTITY_DDL);
  sql.exec(LEGACY_KERNEL_CHANGES_DDL);
  sql.exec(
    "INSERT INTO users (id, email, name, status, created_at) VALUES ('u1', 'ada@example.com', 'Ada', 'active', 1)",
  );
  sql.exec("INSERT INTO teams (id, name, created_at) VALUES ('t1', 'Team', 1)");
}

describe('migrateWithBaseline', () => {
  it('a fresh object runs the baseline', async () => {
    await inEmptyObject(async (state) => {
      await migrateWithBaseline(
        drizzle(state.storage) as never,
        state.storage,
        SET,
        '0001_baseline',
      );
      const sql = state.storage.sql;
      expect(tables(sql)).toEqual(expect.arrayContaining(['users', 'changes', 'app_things']));
      expect(hasColumn(sql, 'users', 'nickname')).toBe(true);
      expect(journal(sql)).toEqual([1, 2, 3]);
    });
  });

  it('marks the baseline on a legacy object and keeps its rows', async () => {
    await inEmptyObject(async (state) => {
      const sql = state.storage.sql;
      legacy(sql, { journaled: true });
      await migrateWithBaseline(
        drizzle(state.storage) as never,
        state.storage,
        SET,
        '0001_baseline',
      );
      expect(sql.exec('SELECT id, email, name FROM users').toArray()).toEqual([
        { id: 'u1', email: 'ada@example.com', name: 'Ada' },
      ]);
      expect(sql.exec('SELECT id, name FROM teams').toArray()).toEqual([
        { id: 't1', name: 'Team' },
      ]);
      expect(hasColumn(sql, 'users', 'nickname')).toBe(true);
      expect(journal(sql)).toEqual([1, 2, 3]);
      // The baseline's named indexes exist, so a later migration can drop them.
      const named = sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")
        .toArray()
        .map((i) => i.name);
      expect(named).toEqual(
        expect.arrayContaining(['users_email_unique', 'api_tokens_token_hash_unique']),
      );
    });
  });

  it('upgrades an object behind on its own migrations', async () => {
    await inEmptyObject(async (state) => {
      const sql = state.storage.sql;
      legacy(sql, { journaled: false });
      await migrateWithBaseline(
        drizzle(state.storage) as never,
        state.storage,
        SET,
        '0001_baseline',
      );
      expect(tables(sql)).toContain('app_things');
      expect(journal(sql)).toEqual([1, 2, 3]);
    });
  });

  it('second start changes nothing', async () => {
    await inEmptyObject(async (state) => {
      const sql = state.storage.sql;
      legacy(sql, { journaled: true });
      const db = drizzle(state.storage) as never;
      await migrateWithBaseline(db, state.storage, SET, '0001_baseline');
      await migrateWithBaseline(db, state.storage, SET, '0001_baseline');
      expect(journal(sql)).toEqual([1, 2, 3]);
    });
  });

  it('unknown baseline tag throws', async () => {
    await inEmptyObject(async (state) => {
      await expect(
        migrateWithBaseline(drizzle(state.storage) as never, state.storage, SET, 'nope'),
      ).rejects.toThrow('unknown baseline nope');
    });
  });
});
