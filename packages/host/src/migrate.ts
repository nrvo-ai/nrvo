// Running an object's migration set when some of its tables may predate generated migrations.
// Until plan 2 the host and kernel created their tables with hand-written DDL in the object
// constructors; an object made then has those tables but its journal lacks the migration that now
// creates them (the set's "baseline"). migrateWithBaseline catches such an object up to the
// baseline, records the baseline as applied, then migrates as usual.

import type { Db } from '@nrvo/kernel';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';

/** A drizzle-kit durable-sqlite migration set (`drizzle/<set>/migrations.js`). */
export interface MigrationSet {
  journal: { entries: { idx: number; when: number; tag: string; breakpoints: boolean }[] };
  migrations: Record<string, string>;
}

const JOURNAL = '__drizzle_migrations';
const key = (idx: number) => `m${idx.toString().padStart(4, '0')}`;

/**
 * Migrate this object with `set`, where `baselineTag` names the migration that creates the host
 * and kernel tables. An object whose `changes` table exists but whose journal stops before the
 * baseline was made by the old DDL: the set's earlier migrations run, the baseline's indexes are
 * created where missing (the DDL wrote inline UNIQUE where Drizzle names an index), and the
 * baseline is recorded as applied without running it. Every other object just migrates.
 */
export async function migrateWithBaseline(
  db: Db,
  storage: DurableObjectStorage,
  set: MigrationSet,
  baselineTag: string,
): Promise<void> {
  const baseline = set.journal.entries.find((e) => e.tag === baselineTag);
  if (!baseline) throw new Error(`unknown baseline ${baselineTag}`);
  const sql = storage.sql;
  const has = (table: string) =>
    sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?",
        table,
      )
      .one().n > 0;
  const legacy =
    has('changes') &&
    (!has(JOURNAL) ||
      sql
        .exec<{ n: number }>(
          `SELECT count(*) AS n FROM ${JOURNAL} WHERE created_at >= ?`,
          baseline.when,
        )
        .one().n === 0);
  if (legacy) {
    const before = set.journal.entries.filter((e) => e.when < baseline.when);
    await migrate(db as never, {
      journal: { entries: before },
      migrations: Object.fromEntries(before.map((e) => [key(e.idx), set.migrations[key(e.idx)]!])),
    });
    for (const stmt of (set.migrations[key(baseline.idx)] ?? '').split(
      '--> statement-breakpoint',
    )) {
      const index = stmt.trim().match(/^CREATE (UNIQUE )?INDEX /);
      if (index) sql.exec(stmt.trim().replace(index[0], `${index[0]}IF NOT EXISTS `));
    }
    sql.exec(`INSERT INTO ${JOURNAL} ("hash", "created_at") VALUES ('', ?)`, baseline.when);
  }
  await migrate(db as never, set);
}
