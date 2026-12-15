# Study on Workers — architecture

```
browser / agent ──► Worker (router: auth, OAuth, MCP, /api/rpc, assets)
                      │ routeOp
          ┌───────────┴───────────────┐
   AccountObject (singleton)      SpaceObject (space:<id>, one per space)
   users, teams, tokens, OAuth    spaces (one row), jobs, changes, outbox,
   personal_teams, spaces_index   documents tables + FTS5 (doc_sections_fts),
                                   wiki tables + FTS5 (pages, sections, claims)
                                   alarm: the outbox's retries and the next feed due
                                   │ outbox: wiki.team (index messages) ─► TeamObject
                                   │ wiki.object (wiki.move) ◄─► TeamObject / SpaceObject
                                   │ prepare-time RPC: wikiView ─► TeamObject
   TeamObject (team:<id>, one per team): the team wiki, its change log and outbox, and the team
   index (every space page's names, links and citations, fed by the spaces' outboxes)
                                   │ outbox: space.indexed / space.updated ─► AccountObject
                                   │ outbox: job.start ─► Workflow (instance id = job id)
                                   ▼
                               DocFetchFlow / FeedPollFlow ──► services/fetch (signed HTTP)
                                 steps ─► SpaceObject.jobStep    fetch, robots, extract, feeds
                                 raw bytes ─► R2 study-documents
```

- **Homes.** Account ops (me, teams, tokens, `spaces.list`, `spaces.create`) run in the account
  object. Ops on a space (`spaces.get/update/proposeSource`, `changes.*`, `jobs.list`) run in the
  space's object. `changes.revert` is homed by its change id, which names the space.
- **Authorization.** The router reads the caller's role in the space's team (from the index) on
  every call; owners and admins manage, members write. Missing access answers `not_found`.
- **Creating a space** is two steps: the index row (in the account's transaction: the code's
  uniqueness holds even under a race), then the space object, started after the commit; once it
  answers, the account marks the row initialized before the create answers. The space object
  also enqueues `space.indexed`, which redelivers the same record until it lands. A failed start
  leaves an uninitialized row that the same create finishes.
- **The index's copy of a space** is what `spaces.list` returns; the space object sends a fresh
  copy on every change (outbox, delivered after the op and retried with backoff), so a list read
  right after a change normally sees it.
- **Documents.** The module's Workers copy (`packages/documents/src/workers`) runs in the space
  object: the same ops as on Postgres, keyword search on SQLite FTS5 (no search by meaning yet).
  Only approved documents are fetched. Approving queues a `doc_fetch` job; the outbox starts its
  `DocFetchFlow`, whose steps plan (in the space), fetch through `services/fetch` (allowlist and
  robots.txt on every hop, in the service), store new bytes in R2, record the snapshot (in the
  space; equal bytes add none), then extract through the service and store text and sections
  (in the space; text in parts under the 2 MB value limit). A document rejected meanwhile gets
  no snapshot.
- **Feeds.** Each space polls its own: the space object keeps its alarm at its next feed due
  (`ownAlarmAt`, merged with the outbox's by `@nrvo/host`, at least a minute ahead), and the
  alarm starts a `feed_poll` job and its `FeedPollFlow` for each due feed with no poll running
  (one arXiv query per alarm). No global sweep or cron: nothing visits every space. New items become proposed
  documents, or approved ones (fetched at once) when the feed has autoApprove, is primary or
  reputable, and a domain entry covers the item.
- **Waiting on jobs.** `jobs.list` with `waitSec` is a long-poll on the space's bus: every job
  change publishes `{ entity: 'job' }` after its commit.
- **The wiki.** The knowledge module's Workers copy (`packages/knowledge/src/workers`) runs a
  space's wiki in its space object and the team wiki in the team's object. Page ids name their
  object (`newScopedId`), so the router needs no lookup. A space page reaches the team (team
  pages its links resolve to, backlinks from other spaces, the team half of `wiki.search` and
  `wiki.lint`) only in an op's `prepare`, by one RPC to the team object (`wikiView`); a team
  object that does not answer gives an empty view marked unreachable, and the op goes on with
  its own wiki. Every space page write sends the page's names, links and citations to the team
  index through the outbox (`wiki.team`, idempotent; `graph.resend` rebuilds it).
- **Moving a page** between a space and the team wiki gives it a new id in its destination (the
  one op whose description differs from Postgres Study's). The source soft-deletes it and sends
  `wiki.moveIn` through its outbox. Undo is the source space's (`wiki.moveUndo` removes the copy
  unless it was edited since); a move out of the team wiki is undone from the destination
  space's change log (`wiki.moveBack` brings the team page back).
