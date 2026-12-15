// Batched reads and writes under SQLite's limit of 100 bound parameters per statement.

import type { Db } from '@nrvo/kernel';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';

/** Split rows into batches. */
export function chunks<T>(rows: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

/**
 * Insert rows in batches small enough for SQLite's 100 bound parameters (each row binds one
 * parameter per column it sets).
 */
export async function insertBatched(
  db: Db,
  table: SQLiteTable,
  rows: Record<string, unknown>[],
): Promise<void> {
  if (!rows.length) return;
  const perRow = Math.max(1, ...rows.map((r) => Object.keys(r).length));
  for (const batch of chunks(rows, Math.max(1, Math.floor(99 / perRow))))
    await db.insert(table).values(batch as never);
}
