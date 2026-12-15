-- Keyword search over a space wiki's claims (wiki.claims): an FTS5 table kept in step by triggers.
-- Columns: the page's title and the claim's text (matched as one document, as Postgres's
-- to_tsvector(title || ' ' || text)), the page id and the anchor (UNINDEXED, the join key).
-- A page's rename re-copies its title. Porter stemming over unicode61, close to Postgres's
-- `english` parser. Space objects only (wiki.claims reads a space wiki).
CREATE VIRTUAL TABLE `wiki_claims_fts` USING fts5(
  title, text, page_id UNINDEXED, anchor UNINDEXED,
  tokenize='porter unicode61'
);
--> statement-breakpoint
CREATE TRIGGER `wiki_claims_fts_insert` AFTER INSERT ON `wiki_claims` BEGIN
  INSERT INTO wiki_claims_fts(title, text, page_id, anchor)
  SELECT p.title, new.text, new.page_id, new.anchor FROM wiki_pages p WHERE p.id = new.page_id;
END;
--> statement-breakpoint
CREATE TRIGGER `wiki_claims_fts_delete` AFTER DELETE ON `wiki_claims` BEGIN
  DELETE FROM wiki_claims_fts WHERE page_id = old.page_id AND anchor = old.anchor;
END;
--> statement-breakpoint
CREATE TRIGGER `wiki_claims_fts_update` AFTER UPDATE ON `wiki_claims` BEGIN
  DELETE FROM wiki_claims_fts WHERE page_id = old.page_id AND anchor = old.anchor;
  INSERT INTO wiki_claims_fts(title, text, page_id, anchor)
  SELECT p.title, new.text, new.page_id, new.anchor FROM wiki_pages p WHERE p.id = new.page_id;
END;
--> statement-breakpoint
CREATE TRIGGER `wiki_claims_fts_title` AFTER UPDATE OF title ON `wiki_pages` BEGIN
  UPDATE wiki_claims_fts SET title = new.title WHERE page_id = new.id;
END;
