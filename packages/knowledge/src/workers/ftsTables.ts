// The module's FTS5 tables (fts.sql, sectionsFts.sql, claimsFts.sql), for queries and the rows
// code writes: their migrations are custom, never generated, so they are not in schema.ts.

import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Pages: title, aliases (JSON text), body (kept by triggers on wiki_pages). */
export const wikiPagesFts = sqliteTable('wiki_pages_fts', {
  rowid: integer('rowid'),
  title: text('title'),
  aliases: text('aliases'),
  bodyMd: text('body_md'),
  pageId: text('page_id'),
});

/** Page sections (written by indexWikiLinks). */
export const wikiSectionsFts = sqliteTable('wiki_sections_fts', {
  trail: text('trail').notNull(),
  text: text('text').notNull(),
  pageId: text('page_id').notNull(),
  s: integer('s').notNull(),
});

/** Claims: page title and claim text (kept by triggers on wiki_claims; space objects only). */
export const wikiClaimsFts = sqliteTable('wiki_claims_fts', {
  title: text('title'),
  text: text('text'),
  pageId: text('page_id'),
  anchor: text('anchor'),
});
