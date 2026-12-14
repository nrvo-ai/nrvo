// The account object's tables, created from DDL strings until drizzle-kit migrations (Task 6),
// must match the Drizzle definitions the code queries through.

import { runInDurableObject } from 'cloudflare:test';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { hostTables } from '../src/index.ts';
import { account } from './helpers.ts';

type Col = { name: string; type: string; notnull: number; pk: number };

describe('account schema', () => {
  it('every host table has the columns of its Drizzle definition', async () => {
    const actual = await runInDurableObject(account(), (_obj, state) =>
      Object.fromEntries(
        Object.values(hostTables).map((t) => {
          const name = getTableConfig(t as SQLiteTable).name;
          const sql = state.storage.sql;
          const unique = sql
            .exec<{ name: string; unique: number; origin: string }>(`PRAGMA index_list(${name})`)
            .toArray()
            .filter((i) => i.unique === 1 && i.origin !== 'pk')
            .map((i) =>
              sql
                .exec<{ name: string }>(`PRAGMA index_info(${i.name})`)
                .toArray()
                .map((c) => c.name)
                .join(','),
            )
            .sort();
          const cols = sql.exec<Col>(`PRAGMA table_info(${name})`).toArray();
          return [name, { cols, unique }];
        }),
      ),
    );
    for (const table of Object.values(hostTables)) {
      const cfg = getTableConfig(table as SQLiteTable);
      const compositePk = cfg.primaryKeys[0]?.columns.map((c) => c.name) ?? [];
      const expected = cfg.columns
        .map((c) => ({
          name: c.name,
          type: c.getSQLType().toLowerCase(),
          notnull: c.notNull || c.primary || compositePk.includes(c.name),
          pk: c.primary || compositePk.includes(c.name),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const got = (actual[cfg.name]?.cols ?? [])
        .map((c) => ({
          name: c.name,
          type: c.type.toLowerCase(),
          notnull: c.notnull === 1 || c.pk > 0,
          pk: c.pk > 0,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      expect(got, cfg.name).toEqual(expected);
      const unique = [
        ...cfg.columns.filter((c) => c.isUnique).map((c) => c.name),
        ...cfg.indexes
          .filter((i) => i.config.unique)
          .map((i) => i.config.columns.map((c) => (c as { name: string }).name).join(',')),
      ].sort();
      expect(actual[cfg.name]?.unique, `${cfg.name} unique`).toEqual(unique);
    }
  });
});
