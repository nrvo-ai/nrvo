-- Keyword search over doc_sections (documents.find): an FTS5 table kept in step by triggers.
-- Columns: the section heading with the document title (weighted most), the heading trail, the
-- text, and the section id (UNINDEXED, the join key: doc_sections has a text primary key, so its
-- rowids are not stable across a VACUUM and are never used). Porter stemming over unicode61,
-- close to Postgres's `english` parser.
CREATE VIRTUAL TABLE `doc_sections_fts` USING fts5(
  title_heading, heading_path, text, section_id UNINDEXED,
  tokenize='porter unicode61'
);
--> statement-breakpoint
CREATE TRIGGER `doc_sections_fts_insert` AFTER INSERT ON `doc_sections` BEGIN
  INSERT INTO doc_sections_fts(title_heading, heading_path, text, section_id)
  VALUES (new.heading || ' ' || coalesce(new.doc_title, ''), coalesce(new.heading_path, ''), new.text, new.id);
END;
--> statement-breakpoint
CREATE TRIGGER `doc_sections_fts_delete` AFTER DELETE ON `doc_sections` BEGIN
  DELETE FROM doc_sections_fts WHERE section_id = old.id;
END;
--> statement-breakpoint
CREATE TRIGGER `doc_sections_fts_update` AFTER UPDATE ON `doc_sections` BEGIN
  DELETE FROM doc_sections_fts WHERE section_id = old.id;
  INSERT INTO doc_sections_fts(title_heading, heading_path, text, section_id)
  VALUES (new.heading || ' ' || coalesce(new.doc_title, ''), coalesce(new.heading_path, ''), new.text, new.id);
END;
