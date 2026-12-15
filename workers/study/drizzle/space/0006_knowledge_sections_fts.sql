-- The sections of wiki pages (wiki.search's best section and snippet): an FTS5 table written by
-- indexWikiLinks on every body write (sections are cut in code: pageSections), one row per
-- section — its heading trail (joined with " > "), its text as read (links and citations as
-- their labels), the page id and the section's index (UNINDEXED). Readers join live pages, so a
-- deleted page's rows wait for its undo. Porter stemming over unicode61, as wiki_pages_fts.
CREATE VIRTUAL TABLE `wiki_sections_fts` USING fts5(
  trail, text, page_id UNINDEXED, s UNINDEXED,
  tokenize='porter unicode61'
);
