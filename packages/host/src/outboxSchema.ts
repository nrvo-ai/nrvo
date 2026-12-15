// The outbox: messages a scoped object owes another object, written in the same transaction as
// the write they describe and deleted once delivered (outbox.ts). Apps include this file in every
// scoped object's Drizzle config; an account object never enqueues.

import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const outbox = sqliteTable(
  'outbox',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    /** The message, as JSON. Never logged. */
    payload: text('payload').notNull(),
    /** Failed deliveries so far. */
    attempts: integer('attempts').notNull().default(0),
    /** Unix ms: not tried again before then. */
    nextAt: integer('next_at').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('outbox_next_at').on(t.nextAt)],
);
