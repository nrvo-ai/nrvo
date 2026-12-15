// The test team object's own table, beside the kernel's change log.
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const notes = sqliteTable('notes', {
  id: text('id').primaryKey(),
  body: text('body').notNull(),
});
