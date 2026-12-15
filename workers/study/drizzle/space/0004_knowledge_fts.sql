-- Keyword search over wiki pages (wiki.search): an FTS5 table kept in step by triggers. Columns:
-- the title, the aliases (as JSON text), the body and the page id (UNINDEXED, the join key:
-- wiki_pages has a text primary key, so its rowids are never used). A deleted page leaves the
-- table and an undone delete comes back. Porter stemming over unicode61, close to Postgres's
-- `english` parser.
CREATE VIRTUAL TABLE `wiki_pages_fts` USING fts5(
  title, aliases, body_md, page_id UNINDEXED,
  tokenize='porter unicode61'
);
--> statement-breakpoint
CREATE TRIGGER `wiki_pages_fts_insert` AFTER INSERT ON `wiki_pages` WHEN new.deleted_at IS NULL BEGIN
  INSERT INTO wiki_pages_fts(title, aliases, body_md, page_id)
  VALUES (new.title, new.aliases, new.body_md, new.id);
END;
--> statement-breakpoint
CREATE TRIGGER `wiki_pages_fts_delete` AFTER DELETE ON `wiki_pages` BEGIN
  DELETE FROM wiki_pages_fts WHERE page_id = old.id;
END;
--> statement-breakpoint
CREATE TRIGGER `wiki_pages_fts_update` AFTER UPDATE ON `wiki_pages` BEGIN
  DELETE FROM wiki_pages_fts WHERE page_id = old.id;
  INSERT INTO wiki_pages_fts(title, aliases, body_md, page_id)
  SELECT new.title, new.aliases, new.body_md, new.id WHERE new.deleted_at IS NULL;
END;
