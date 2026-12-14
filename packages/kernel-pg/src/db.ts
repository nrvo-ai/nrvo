// The database handle the kernel works with. The variant creates the Drizzle client (it knows
// every module's tables) and hands it over once at startup with `configureKernel`.

import type { Sql } from 'postgres';
import type { Db } from './register.ts';

// Live bindings: importers see the handle once it is set.
export let db: Db = undefined as unknown as Db;
export let sqlClient: Sql = undefined as unknown as Sql;

export function useDatabase(database: Db, client: Sql): void {
  db = database;
  sqlClient = client;
}

/** Postgres schema of the kernel's tables; connections put it on their search_path. */
export const KERNEL_SCHEMA = 'kernel';
