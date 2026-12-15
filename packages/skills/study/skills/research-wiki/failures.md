# Batching, lint fixes and failure handling

## Batching

- Read many pages in one call: `wiki_list {showId, include: "body", kind, limit}` (`kind` takes
  one value). Find the exact line for a patch with `wiki_list {find}` (first 10 lines per page)
  instead of reading pages.
- `documents_read` returns the whole outline every time. Read sections in pages of up to
  `maxChars: 60000` (default 40000, max 100000), following `nextSection`; a long section may
  come in parts (`2.1`, `2.1~2`, …): use those paths as they are. Don't re-read; use
  `documents_find` for targeted lookups (`trust: ["primary", "reputable"]` for evidence that
  carries a claim alone). A result with `relaxedQuery: true` also lists hits holding only some of
  the words (at least half): after the full matches when searched by words only, in fused order
  with meaning (see each hit's `matchedBy`); each hit's `fetchedAt` is when its snapshot was
  fetched.
- Before writing a page, `wiki_search {showId, query}` finds the pages (and the section) that
  already cover the subject, with each page's hub: extend those instead of adding a near-duplicate.
- `recordings_transcript` pages stop at `maxChars` (default 40000): follow `nextFromSec`.
  `ranges` (up to 20, each ≤ 1800 s) checks several cited stretches in one call.
- `wiki_patch` takes many `edits` in one call, applied atomically. Prefer it to re-sending a
  body. Long bodies go up as files: `wiki_createUpload`, then `curl -sfT <file> <uploadUrl>`
  and `bodyUploadId`. Headless runs can use `rpc.mjs <op> @input.json --file bodyMd=<file>`.
- Issue independent reads in one message. Start a stage's agents (up to the cap) in one message.
- `wiki_recordGate` takes at most 30 results per page per hour. Record each gate once per
  revision.

## Lint fixes

- `unresolved`, `orphans`, `layout`: link, create on the page list, or fix the layout.
- `study.docCitations`: `moved`/`changed` → check with `documents_locate`, then re-quote or
  re-save; `gone` → re-read the section and re-cite, or drop the citation (a claim left without
  a primary or reputable citation, or two community ones, becomes weak); `stale_snapshot` →
  save the page again; `team_page` → move the passage to a space page and link it;
  `unknown_document` → fix the document id (`documents_list`) or drop the citation; `no_text` →
  wait for the fetch (`jobs_list`) or retry it with `documents_refetch`, then lint again;
  `withdrawn` → a person withdrew the document (or never approved it): it counts as no evidence —
  replace the citation with another source's quote (`wiki_list {showId, citesDocument}` lists
  every page and claim citing it) or drop it; never re-propose it.
- `study.claims` (malformed, weak, stale): fix the line, strengthen, or leave weak and report.
  Weak counts the allowlist's tiers as they are now: a source a person downgraded or removed
  weakens its claims. Also: more than 3 citations → keep the 3 strongest; `superseded` without
  `superseded by [[Page#claim-M]]` → add the link; `consensus` but a source page lists it under
  `## Contradicts` → mark it `contested`, or, when the entry only narrows it, mark the entry
  `(qualifies)` or move it to Supports (pages.md → Source page).
- `number "…" is in none of its quotes`: quote the passage that states the number, or drop it
  from the claim.
- `study.docsWithoutSourcePage`: backfill with a source-page-only reader (SKILL.md → Read).
- `study.longQuotes`: paraphrase.
- `study.untranscribedCitations`: cite another source or remove the citation.
- Recording citations out of range: re-check with `recordings_transcript` `ranges`.

## Failures

- **Fetches.** A failed fetch or extraction (`documents_list` → `fetchError`; `jobs_list` →
  `failed` with `documentId`): retry once with `documents_refetch {documentId}` (it answers
  `conflict` while a fetch is queued or running: wait instead), then wait with `jobs_list
  {spaceId, documentId, status: ["queued","running"], waitSec: 30}`. If it fails again, skip the
  source and report it. Don't re-propose it.
- **Every fetch fails** (or nearly every one, across sites, with the same error): suspect the
  system (worker, extraction, network), not the sources. Stop before Read, don't retry in a
  loop, and report the error text and document ids so a person can fix the deployment.
- **No text yet** (`snapshot: null`, or a recording not `done`): wait with `jobs_list`, at most
  5 minutes, then carry it over.
- **`conflict` on a save:** re-read, redo the edit with `baseRevision`, retry once. A conflict
  with a person's edit goes the person's way: report it.
- **`not_found`:** wrong id or no access. Re-list; don't guess ids.
- **A failed agent:** retry once with the same brief, then mark its source or hub failed in the
  report and continue.
- **Rate limits:** `rpc.mjs` retries 429, 502, 503 and 504 itself. The gate cap answers
  `conflict` naming the cap: wait; don't retry it like an edit conflict.
- **Undo** only through `changes_revert`, and only agents' changes. Never undo a person's change.
- **Tool problems** (missing, failing, or costing far too many calls): note them in the report
  with the call that failed.
