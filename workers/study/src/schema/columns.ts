// Column helpers shared by Study's account-side and space-side tables (SQLite, as the host's).

import { integer } from 'drizzle-orm/sqlite-core';

/** Unix time in milliseconds, read as a Date. */
export const ms = (name: string) => integer(name, { mode: 'timestamp_ms' });

/** Set by the app on insert (the DDL has no default). */
export const now = (name: string) =>
  ms(name)
    .notNull()
    .$defaultFn(() => new Date());

export const bool = (name: string) => integer(name, { mode: 'boolean' });
