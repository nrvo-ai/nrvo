// The generated baseline of the host account set must build exactly the database the old
// hand-written DDL built (HOST_IDENTITY_DDL and KERNEL_CHANGES_DDL up to 734f6a6): objects made by
// that DDL are marked as having run it (migrateWithBaseline), so any difference would split
// deployed objects from new ones.

import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { MigrationSet } from '../src/index.ts';
import {
  LEGACY_HOST_IDENTITY_DDL,
  LEGACY_KERNEL_CHANGES_DDL,
  type SchemaSnapshot,
  schemaSnapshot,
} from '../src/testing.ts';
import accountSet from './drizzle/account/migrations.js';

/** Empty a fresh object, then build its schema with `build`; return the snapshot. */
function built(name: string, build: (sql: SqlStorage) => void): Promise<SchemaSnapshot> {
  const stub = env.TEAM.get(env.TEAM.idFromName(`schema-${name}-${Math.random()}`));
  return runInDurableObject(stub, (_obj, state) => {
    const sql = state.storage.sql;
    sql.exec('PRAGMA foreign_keys = OFF');
    for (const { name: t } of sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%'",
      )
      .toArray())
      sql.exec(`DROP TABLE "${t}"`);
    sql.exec('PRAGMA foreign_keys = ON');
    build(sql);
    return schemaSnapshot(sql);
  });
}

describe('host account schema', () => {
  it('the generated host baseline equals the legacy DDL', async () => {
    const legacy = await built('legacy', (sql) => {
      sql.exec(LEGACY_HOST_IDENTITY_DDL);
      sql.exec(LEGACY_KERNEL_CHANGES_DDL);
    });
    const generated = await built('generated', (sql) => {
      for (const stmt of (accountSet as MigrationSet).migrations.m0000!.split(
        '--> statement-breakpoint',
      ))
        if (stmt.trim()) sql.exec(stmt);
    });
    expect(generated).toEqual(legacy);
    // What a column-only comparison would miss.
    expect(legacy.team_members!.indexes).toContainEqual({
      name: 'team_one_owner',
      unique: 1,
      partial: 1,
      columns: ['team_id'],
    });
    expect(legacy.changes!.checks).toEqual(['changes_scope']);
  });
});
