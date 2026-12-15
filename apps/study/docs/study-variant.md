# Study variant — design

Status: built (2026-12-10); the sections up to Build order are the original proposal, the "as
built" sections describe what exists. The second app built on the platform modules
([platform-modules.md](../../../docs/developers/platform-modules.md)). A **space** (a course or a research topic) collects
**sources** — documents (papers, blog posts, docs pages) and recordings (lectures, talks,
YouTube playlists) — and agents turn them into a cited **wiki** and, from it, **Claude Code skills
and agents** exported as a plugin.

First test application: a research wiki on **developing distributed applications with Claude**
(architecture, the Claude API, MCP, agents, security, reliability, evals, cost…), built from
trusted lab publications and other reliable sources, and turned into a plugin of skills and
agents for building such applications.

## Decisions

| Area        | Decision                                                                                                                                                                                                                                            |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Variant     | One "Study" app; a space can hold documents, recordings or both. Separate deployment from AutoLogger (own DB and users); a personal team per user                                                                                                   |
| Sources     | A curated **allowlist** per space (domains and feeds) with a trust tier per entry. The server fetches URLs and PDFs and keeps dated text **snapshots**. Agents may _propose_ sources; a human approves them                                         |
| Freshness   | The worker watches allowlisted feeds (RSS/Atom, arXiv queries, changelogs) and ingests new items. Pages record what version/date they cite; lint flags pages whose sources changed or were superseded                                               |
| Citations   | Quote anchors tied to a snapshot: `[label](@doc:<docId>#"exact quote")`, stored as a W3C TextQuoteSelector (exact + prefix/suffix) + section path + snapshot id; re-anchored on new snapshots like transcript edits; flagged when the quote is gone |
| Copyright   | Full-text snapshots are private to the space (members and their agents), never served publicly. Pages and exports carry paraphrase, short quotes (≤ 2 sentences) and links; export lint blocks long verbatim passages                               |
| Evidence    | Claim-level: practice pages list claims, each with citations, status (`consensus`, `contested`, `superseded`), the model/product versions it applies to and the date checked                                                                        |
| Topic map   | A seed set of hubs; agents propose new hubs, a human approves                                                                                                                                                                                       |
| Output      | `skill` and `agent` are wiki page kinds that cite the claims behind each instruction; the app exports them as a Claude Code plugin to a **new marketplace repo** (e.g. `kwcantrell/claude-dev-practices`) as versioned releases                     |
| Export gate | Traceability lint, plugin eval suite, human approval, security review, version pinning, least-privilege tools, description/trigger check, cost and latency notes, regression evals on claim changes (below)                                         |
| Runs        | A `research-wiki` pipeline skill, run on demand and on a schedule (cloud scheduled task)                                                                                                                                                            |
| LLM rule    | Unchanged: the app never calls an LLM. Agents read, write pages, draft skills and run evals over MCP                                                                                                                                                |

## Modules

```
packages/kernel-pg       (exists)
packages/media        recordings (step 4 of the platform plan)
packages/transcripts  (exists) transcripts of recordings
packages/documents    NEW: document sources — fetch, snapshot, extract, sections, anchors, feeds, allowlist
packages/knowledge    (exists) + doc citation kind, claims, configurable page kinds, skill/agent export
apps/study            NEW: the Study variant (thin): spaces, onboarding, its MCP surface and UI
```

Modules never import each other; `apps/study` (like `apps/autologger/server` for AutoLogger) implements their
hosts and wires them together.

### packages/documents

- **Tables** (schema `documents`): `doc_sources` (allowlist entries: domain or feed URL, kind
  `domain` / `rss` / `atom` / `arxiv_query` / `changelog`, trust tier `primary` (the vendor's own
  docs and research) / `reputable` (peer-reviewed, standards bodies, major labs) / `community`,
  approved by, notes); `documents` (canonical URL, title, authors, published/updated dates,
  source entry, status `proposed` / `approved` / `rejected`); `doc_snapshots` (document, fetched
  at, content hash, ETag/Last-Modified, S3 key of the raw bytes, extracted text, licence if
  stated); `doc_sections` (snapshot, path like `3.2`, heading, character range) for agents to read
  by section; `feed_items` (feed, item URL, seen at, document once ingested).
- **Fetching** (worker jobs): `doc_fetch` (HTTP with conditional requests, size and type limits,
  robots.txt respected, allowlisted domains only, SSRF guard); `doc_extract` (HTML → readable
  text with headings; PDF → text with page numbers and sections; arXiv: prefer the HTML/LaTeX
  version when present); `feed_poll` (per feed, on its interval).
- **Ops** (MCP): `documents.propose` (agent suggests a URL; needs approval unless its domain is
  allowlisted at `primary`/`reputable`), `documents.approve` / `reject` (human, web),
  `documents.list`, `documents.read` (by section, paged like `transcript.text`, with the snapshot
  id), `documents.find` (ranked full text, plus meaning when embeddings are on, across a space, optionally by trust tier),
  `documents.diff` (what changed between two
  snapshots, by section), `documents.refetch` (retry a failed fetch or extraction),
  `documents.note` (agents triage proposals: a note for the reviewer, a topic hint and a verdict
  — `relevant`, `maybe` or `off-topic`, which `documents.list` filters by; change entity
  `document_triage`, so undoing it never touches a decision),
  `sources.list` / `sources.save` (the allowlist; owner/admin; `sources.list` gives each feed's
  `nextPollAt`), `sources.poll` (poll one feed now; agents and web, `write`).
- **Anchors**: `resolveQuote(snapshotId, selector) → { sectionPath, start, end } | null` and
  `reanchor(selector, newSnapshotId)` using the same normalized-text matching as transcript
  re-anchoring (exact, then fuzzy within the section, then the whole document).
- **Host**: scope resolution (space), storage (kernel S3), publishing.

### Knowledge additions

1. **Citation kinds become pluggable** (planned in the platform doc): `source` (recordings,
   `@session:start-end`, unchanged) and `doc` (`@doc:<docId>#"quote"`). Each kind provides parse,
   resolve (via host), lint and render. The `wiki_citations` table gains `kind` and a JSON
   `selector`.
2. **Configurable page kinds** from the variant config, with their required sections. Study:
   `hub`, `concept`, `practice`, `pattern`, `risk` (threats and failure modes), `decision`
   (trade-off records), `source` (one per important document: summary, credibility, what it
   covers), `question`, `theme` (a summary of one community of related pages; see Themes below),
   `skill`, `agent`.
3. **Claims.** A `## Claims` section in practice/pattern/risk pages, written as a list the
   linter parses: `- <claim> — status: consensus|contested|superseded; applies: <versions>;
   checked: <date>; [cite](@doc:…) [cite](@doc:…)`. Indexed into a `wiki_claims` table (page,
   ordinal, text hash, status, applies, checked, citations) so skills can cite claims and lint
   can follow them.
4. **Skill and agent pages.** Body = the SKILL.md / agent .md that will be exported (frontmatter
   included), where every instruction line ends with a claim reference (`[[Page#claim-3]]`).
   Sections: `Instructions`, `Evals`, `Security review`, `Versions`, `Notes`.
5. **Export** (`knowledge.export` op + worker job): assembles approved skill/agent pages of a space
   into a plugin tree (`.claude-plugin/plugin.json`, `skills/<name>/SKILL.md`,
   `agents/<name>.md`, eval files, a `SOURCES.md` listing cited documents with links), runs the
   app-side gates, and pushes a release branch/tag to the configured git repo (a GitHub App or a
   deploy key held by the space; the push is the only outward action and needs owner/admin).

## Export gate

App-side checks (lint, run on every save and again at export):

- **Traceability**: every instruction line cites a claim; every cited claim exists, is not
  `superseded`, and has ≥ 1 citation from a `primary` or `reputable` source (or two `community`).
- **Version pinning**: the skill's `Versions` section names the models, SDKs and APIs it targets;
  it is flagged when a cited source about those changes (new snapshot with a changed section) or
  when a claim it cites changes status.
- **Least privilege**: agent/skill `allowed-tools` must be listed explicitly; wildcard or
  write-capable tools need a justification line that cites a claim.
- **Copyright**: no quote over 2 sentences / ~50 words; no snapshot text copied into exports.
- **Cost and latency**: practices tagged as affecting cost or latency must carry a note in the
  skills that use them.

Agent-side checks (recorded on the page as results, with the run that produced them; export
requires them to be current — newer than the last change to the skill or its claims):

- **Evals**: each skill has eval cases (`claude plugin eval` format) written from its claims;
  they must pass. **Regression**: when a cited claim changes, its skills' evals re-run.
- **Description / trigger check**: the skill-reviewer agent confirms the description makes
  Claude pick the skill up when it should (and not otherwise).
- **Security review**: a checklist driven by the wiki's own `risk` pages — prompt-injection
  exposure (untrusted input reaching tool calls), secrets handling, tool permissions,
  data exfiltration paths, supply chain (pinned dependencies) — result `pass` / `pass with notes`.
- **Plugin validation**: the plugin-validator agent on the assembled tree.

Human gate: a space owner/admin approves each skill/agent **version** in the web app (diff vs
the last exported version, gate results inline). Export ships only approved versions.

## Seed topic map

Hubs to start with (agents propose more; a human approves):
architecture and orchestration of multi-agent systems · the Claude API and model selection ·
prompt and context engineering · tools and MCP · agents and the Agent SDK · security (prompt
injection, secrets, permissions, sandboxing) · reliability (retries, idempotency, rate limits,
fallbacks) · evals and testing · observability and tracing · cost and latency · data, privacy and
compliance · deployment and operations.

Seed allowlist (to confirm when the space is created): Anthropic (docs, engineering blog,
research, news), Claude Code docs, MCP specification and docs; arXiv (cs.CL, cs.AI, cs.CR
queries); OWASP (LLM Top 10, ASVS), NIST (AI RMF); peer labs' research blogs as `reputable`.

## The research-wiki pipeline (plugin skill for the Study variant)

Like `knowledge-graph`, one skill with stages, run on demand or on a schedule:

1. **Intake**: process new feed items and proposals (summaries for triage; humans approve
   non-allowlisted ones).
2. **Read**: for each new or changed document (by snapshot diff), one agent reads it by section
   and writes/updates the `source` page and the claims it supports or contradicts.
3. **Synthesize**: update practice/pattern/risk/decision pages and hubs; set claim statuses
   (contested when sources disagree; superseded when a newer primary source replaces advice).
4. **Lint**: `wiki.lint` for the space (citations, claims, staleness, copyright).
5. **Skills**: create or revise skill/agent pages whose claims changed; write evals; run evals,
   the trigger check, the security review and plugin validation; record results.
6. **Report**: what changed, what needs human approval (sources, hubs, skill versions).

## Build order

1. **Media module** (platform step 4; done).
2. **`packages/documents`** with fetch/extract/feeds/anchors and its ops, plus a fake-host test
   variant.
3. **Knowledge additions**: pluggable citation kinds (`doc`), configurable page kinds, claims,
   skill/agent pages, export with app-side gates.

   4a. **`packages/ui`**: shared design system and the wiki/transcript views, extracted from
   `apps/autologger/web` with no visible change to AutoLogger.

4. **`apps/study`**: spaces (course/topic), personal team per user, allowlist and approval
   screens, the wiki (reusing knowledge's screens once a shared UI package exists — see the
   platform doc's step 2 notes), skill version approval, its MCP endpoint.
5. **`research-wiki` skill** and agents in a Study plugin; the first run on the seed map;
   the export repo created.

Each step is its own PR, reviewed like steps 1–3 of the platform plan.

## Decided after review (2026-12-10)

- **Shared UI package.** Extract `packages/ui` (the design system primitives, the wiki page view
  and editor, the transcript view, the RPC/query hooks they need behind a small provider) from
  `apps/autologger/web` before building `apps/study`; both apps mount it. Build-order step 4a above.
- **Export credentials: a GitHub App.** One app installed on the export repo (contents write on
  that repo only); the Study deployment holds its private key; the space stores the installation
  and repo. Pushes are release branches/tags, never force-pushes to the default branch.
- **First test includes recordings.** Documents _and_ conference talks (YouTube) from the start,
  so the space exercises both citation kinds (`@doc:` and `@session:` ranges) and the media and
  transcripts modules in the Study variant.
- **Hosting: this machine.** A separate compose project (own Postgres database, S3 bucket, ports
  and `.env`) beside the AutoLogger dev stack; `apps/stt` and the embedding service are shared.

## Documents as built (build-order step 2, 2026-12-10)

`packages/documents` exists; AutoLogger does not use it (its op lists are unchanged) and
`apps/study` will wire it. Where it differs from the plan above, or settles what the plan left open:

- **Own migrations.** The module has its own `drizzle.config.ts` and `drizzle/` folder and a
  `migrateDocuments(conn)` helper (journal table `drizzle.__drizzle_migrations_documents`), and
  its tables have **no foreign keys outside the `documents` schema** (space, team and user ids are
  plain ids). It is the first module whose migrations a variant applies separately, which is what
  `apps/study` needs (it composes modules without AutoLogger's migrations). Kernel, media,
  transcripts and knowledge migrations still live in `apps/autologger/server/drizzle`: `apps/study` will
  need a way to apply those modules' migrations without AutoLogger's own tables — a decision for
  step 4. (Settled in step 4: Study generates its own set from the module schemas,
  `apps/study/server/drizzle`; see study.md, Migrations.)
- **Tables as planned**, plus: `documents.trust` (copied from the allowlist entry it came through;
  null for a one-off human approval — what the ops, `documents.find` and lint report is the
  tier **now** (`liveTrust`): the most trusted of the document's own entry as it is today (a
  `domain` entry only while it still covers the URL) and the best `domain` entry covering the URL
  today, else null; so downgrading and removing an entry agree), `note`, `proposed_by/via`, `decided_by/at`,
  `latest_snapshot_id`, `fetch_error`; `doc_snapshots.final_url` (after redirects; arXiv's HTML or
  PDF), `extractor`, `extract_error`; `doc_sections.text` (a copy of the range, with a tsvector, for
  `documents.find`), `heading_path` (the heading trail, "Guide > Setup") and `doc_title`: the
  tsvector weighs the section heading and document title A, the trail B and the text D, so a
  section is found by the context it sits in (migrations 0003–0005; 0005 backfills older rows from
  their numbered paths). Since extractor `documents/2` a section longer than 3000 characters is
  split into parts at paragraph, then sentence boundaries, keeping heading and trail: paths "2.1",
  "2.1~2", "2.1~3" (`src/sections.ts`). Older snapshots keep their sections; quote anchors and
  `documents.diff` treat a section's parts as one section, so citations made before stay `same`. Snapshot text is stored whole in `doc_snapshots.text`; sections are ranges of
  it. Raw bytes go to kernel storage when it is configured; without storage the text is extracted
  at once and no bytes are kept.
- **Jobs** are plain handlers the variant's worker calls: `runDocFetch`, `runDocExtract`,
  `runFeedPoll`, plus `dueFeeds()` for the variant's scheduler. Fetch results (snapshots, feed
  items) are source data and are not change-logged, like transcript runs.
- **Fetching rules.** Only `approved` documents are fetched. A document fetch may reach the
  space's `domain` entries and the document's own host (so a human approval of an off-list URL
  allows that one document, not its domain) — **not** its feeds' hosts: a trusted feed on a shared
  host (github.com, medium.com) must not open that whole host. Polling a feed may reach the feed's
  own host (and `export.arxiv.org` only for `arxiv_query` sources). Any port on an allowed host is
  allowed (hosts are matched by name; the address checks below still apply). Every hop, including
  redirects, is checked against those hosts, against robots.txt, and against public addresses only
  (`guardedFetch`: private, loopback, link-local, CGNAT, metadata, IPv4-mapped and IPv4-compatible
  `::/96` and every non-global-unicast IPv6 range refused after DNS resolution, on the address
  actually connected; one connection per request, no keep-alive pool). The content type is checked
  from the response headers before the body is read.
- **robots.txt** is honoured on every hop for every document and feed — **except the arXiv API**
  (`arxiv_query` sources): `export.arxiv.org/robots.txt` addresses crawlers, while API access is
  governed by arXiv's API terms (≤ 1 request / 3 s). A shared limiter (`waitForHostSlot`: a
  Postgres advisory lock per host plus `documents.host_requests.last_request_at`, on the database
  clock) spaces arXiv API requests ≥ 3 s apart across all spaces and worker processes; a source
  polls at most every 15 min, and `dueFeeds` hands out one `arxiv_query` source per call.
- **Domain entries** (`urls.ts`): `example.com` (that domain; fetching also reaches its
  subdomains), `*.example.com` (the domain and every subdomain, explicitly) or a path entry
  `github.com/anthropics` (pages under that path, at path-segment boundaries, case-sensitive, on
  that host or www. and its port — the default unless the entry names one, `host:8443/path`; a
  URL whose path holds `%2F` or `%5C` never matches). `sources.save` normalizes and validates them (a `*.` entry with a path,
  `..` segments or other characters are a bad request). A path entry does not open its whole host
  for fetching: its documents reach their own host like any approved document.
- **Approval of an agent's proposal** (Study's `approvalPolicy`, `hosts.ts`): an MCP
  `documents.propose` is approved at once only when a primary/reputable `domain` entry names the
  URL explicitly — the entry's own host (`example.com`, `www.example.com`), any subdomain of a
  `*.example.com` entry, or a page under a path entry. A subdomain of a plain entry
  (`docs.example.com` under `example.com`) waits for a person. Proposals from the web app (a
  person) keep the module default (any match at primary/reputable); feeds keep theirs. The seed
  allowlists `*.anthropic.com` and `*.claude.com` (the docs live on subdomains); existing spaces
  keep their plain entries, and the Sources screen offers "Also allow subdomains" on each (see
  study.md → Upgrade notes).
- **Feeds.** Items become documents `proposed`, unless a person opted the feed in (its
  `autoApprove`, the Sources screen's "Auto-approve items"; off by default): then an item is
  `approved` when the feed is primary/reputable **and** the item's URL falls under one of the
  space's `domain` entries. A `domain` entry alone never approves a feed's items: a space that
  trusts `openai.com` for citing a few pages must not take in every post of its blog. A feed
  redirected to a host off the allowlist fails with `pollError` naming the target ("feed moved to
  … (host not on the allowlist)"). A `changelog` source is
  one page re-fetched on every poll (changes show up as new snapshots and in `documents.diff`).
- **Extraction limits.** Fetched bytes are hostile input. Before parsing: HTML ≤ 5 MB,
  ≤ 150k elements, nesting ≤ 256 (void elements and those with optional end tags not counted;
  deep nesting made Readability quadratic — 22 s on 2,000 nested divs — and overflowed the stack
  at 8,000); PDF ≤ 500 pages. After: ≤ 3M characters and ≤ 2,000 sections. Extraction runs in a
  worker thread with a 30 s timeout and a 512 MB heap cap; a breach, timeout, stack overflow or
  out-of-memory is a permanent extract failure (`doc_snapshots.extract_error`,
  `documents.fetch_error`). All limits are settings. The worker thread answers with one tagged
  message (`{ type: 'extract-result', ok, … }`); the parent ignores anything else on the channel
  (under `node --watch` every thread posts its dependency list to the parent).
- **Retrying.** `documents.refetch` (agents and web, `write`) queues `doc_fetch` again for an
  approved document; it answers `conflict` while a `doc_fetch` / `doc_extract` of that document is
  queued or running (`DocumentsHost.hasActiveDocumentJob`; both jobs carry `documentId` in their
  payload). When the latest snapshot has no text (its extraction failed), the fetch is
  unconditional and unchanged bytes are extracted again instead of answering "Unchanged".
  `sources.poll` (agents and web, `write`) likewise queues one `feed_poll` now and answers
  `conflict` while one of that feed is queued or running (`DocumentsHost.hasActiveFeedPoll`,
  checked with the entry's row locked) or within 60 s of its last poll; a
  feed's `nextPollAt` follows `dueFeeds`' rule (added, or `lastPolledAt` + `pollIntervalMin`), and
  the worker queues a due feed on its next scheduler tick (`STUDY_FEED_TICK_SEC`).
- **Ops.** `documents.approve`, `documents.reject`, `documents.withdraw` and `sources.save` are
  **web-only** and need `manage`: the trust decisions stay human. The Documents screen's bulk
  actions (approve, reject or withdraw the selected documents with one note) call these ops once
  per document, so each decision is its own change and undoes on its own. Decisions follow the status:
  approve anything not approved, reject a proposal, withdraw an approved document (with a
  required note; status `withdrawn`, never fetched again; re-approving keeps its snapshots). Each
  is a `document` change with before/after of the decision fields, so undo restores the previous
  status. Approving (again) queues a fetch. A withdrawn document's citations anchor as
  `withdrawn` (below): no evidence. Withdrawal reaches skill and agent pages through the claims
  they cite (weak, plus a `versions` issue); every page citing it
  directly lists it in `sourceChanges` (`wiki.get`, and `wiki.list sourcesChanged: true` as a
  worklist, computed when read from the citation indexes: `document_withdrawn`, `document_changed`
  after the page's last save, `transcript_edited` / `retranscribed` for recordings, the latter also when another run
  became the recording's transcript, including undoing a switch); pages that
  reach it only through a claim (decisions, questions) see it as that claim's weak status in lint. Releases already pushed are untouched. `documents.read` returns the full outline every time
  and pages section texts by `fromSection` / `nextSection` with a character budget.
  `documents.find` searches the latest snapshot of approved documents (websearch syntax, `«…»`
  snippets), ranked with length normalization (`ts_rank(…, 1)`), filtered by `trust` tiers (the tier each document counts at now), each
  hit with its snapshot's `fetchedAt`; when fewer than `limit` sections match every word, sections
  matching at least half of them follow and `relaxedQuery: true` says so. With `EMBED_URL`,
  `documents.find` and `wiki.search` also rank by meaning (sections and wiki chunks embedded with
  their title and heading trail into the kernel's `text_vectors`; documents at extraction and
  both in the worker's backlog pass) and fuse the two rankings by reciprocal rank, each hit
  saying `matchedBy` (in `documents.find` the words ranking is then read at least 50 deep, so
  half-the-words matches can join below that many full ones, and a half-the-words match weighs
  half a full one, so it does not crowd out the best meaning hits, none of which is cut); `meaning: false` searches words only.
  `wiki.search` (knowledge module, `ops/search.ts`, registered by Study only) ranks wiki pages
  and names the best-matching section, a snippet and the page's `**Hub:**`. `wiki.claims`
  (`ops/study.ts`) searches the claim index (`wiki_claims`) one claim at a time, by words, status
  (superseded left out unless asked), tag, cited document or page, each hit with its
  `[[Page#claim-N]]` link; `wiki.get` returns one heading's part of a page (`section`, both apps)
  or chosen claim lines (`claims`, Study's catalog only), marked `partial`. `wiki.search` and
  `wiki.list` (Study's catalog) filter by `hub` — the pages whose `**Hub:**` line names that hub
  (its title, alias or pageId), matched per row in SQL (`hubNorm`), no column — and by
  `updatedSince` (`wiki.list` in both apps, and Study's `wiki.search`).
- Rejected and withdrawn documents are readable (`documents.read` / `diff`) only by space managers;
  others get `not_found`, as `find` never returns them. `documents.list`'s `query` is a literal
  substring (`%` and `_` escaped). `documents.diff` matches sections by path (parts joined), then heading, and returns word counts and
  up to three excerpts per changed section.
- **Anchors.** The plan said "the same matching as transcript re-anchoring". The generic part
  (normalized tokens, word distance, token diff) moved into the kernel (`packages/kernel-pg/src/text.ts`),
  shared by both modules; transcripts re-exports it unchanged. The quote matcher itself is
  documents' own (`findQuote`): exact match with whitespace, curly quotes and dashes normalized,
  disambiguated by prefix/suffix context and the selector's section; else a fuzzy word window
  (≤ 0.35 word distance — about a third of the words changed — wider than transcripts' 0.25,
  since prose is edited more freely than a transcript is re-heard). `reanchor` reports `same`,
  `moved`, `changed` (fuzzy: re-check the citation) or `gone`.
- **Extraction.** HTML: Mozilla Readability on a linkedom DOM, sections from h1–h6 numbered from
  the top heading level present (Readability drops the page's h1, so an article's h2s become
  `1`, `2`, …). When Readability keeps under 70 % of the page's prose (link text not counted;
  reference pages of many sibling sections, such as PostgreSQL's manual, where it picks one), the
  page's content root (`#docContent`, `main`, `[role="main"]`, a single `article`, else the body)
  is walked instead, with its nav, header, footer, aside and DocBook Prev/Up/Next chrome removed.
  That path keeps the page's h1, so numbering starts one level higher; `extractor` labels it
  `html-root` (else `html-readability`). PDF: unpdf (pdf.js); headings from the PDF outline when
  it matches lines, else numbered heading lines (`3.2 Method`), else one section per page (`p3`).
  Licence: only from `rel="license"` / `dc.rights` meta today (arXiv's HTML pages carry none we
  detect).
- **Change log.** Entities `document` and `doc_source`; the space id goes in the kernel's
  `show_id` column (AutoLogger's name for it) and the team in `team_id`. The variant registers
  `documentChangeEntities`.
- **Live check** (opt-in `scripts/smoke.ts`): Anthropic's "Building effective agents" (redirected
  from /engineering to /research, same allowlisted domain) → 18 sections, 17.7k characters;
  arXiv 2310.06770 → its HTML version, 46 numbered sections, 126k characters; an arXiv API query →
  25 items, all proposed (community tier).

## Knowledge additions as built (build-order step 3, 2026-12-10)

Everything is in `packages/knowledge` and stays **off** unless the variant passes
`extensions` to `configureKnowledge` (AutoLogger doesn't): its op list, op schemas and
descriptions, `wiki.lint` output and the parsing of existing pages are byte-identical to before
(evidence in the PR: a `listOps` diff and `wiki.lint` / `wiki.get` / `graph.entities` on eight
real shows, main vs branch).

- **Switches** (`KnowledgeConfig`): `kinds` (the page kinds; the variant builds its op inputs with
  `knowledgeOpInputsFor(kinds)`, which returns AutoLogger's catalog object itself for AutoLogger's
  kinds), `layout` (as before; Study adds practice/pattern/risk `Summary, Claims` and
  skill/agent `Instructions, Evals, Security review, Versions, Notes`), and `extensions`:
  `docCitations`, `claimKinds`, `skillKinds: { skill, agent }`, `claimStaleDays` (180).
  `descriptions` (by op name) replaces the module's `wiki.*` op descriptions in the variant's
  words: the module's text is AutoLogger's (shows, sessions, recaps). `variantDescribed` makes
  each registered op read its description through `opDescription` when the tool list is built;
  `wiki.lint` appends its `study` note after the override. Study's text is in
  `apps/study/server/src/knowledgeDescriptions.ts`. AutoLogger passes none: its `listOps` / MCP
  tool-list hash is unchanged. Study's descriptions name `spaceId`: the kernel's `inputAliases`
  (`apps/study/server/src/kernel.ts`) lets Study's wiki, graph and `knowledge.export` ops take it
  in place of the modules' `showId`.
- **Citation kinds.** Rather than a registry refactor of the source-citation code (which every
  AutoLogger page, moment and compilation stands on), document citations are a second, separate
  parser (`contract/study.ts` `docCitations`) and index. Syntax:
  `[label](@doc:<docId>#"exact quote")`, optionally `before="…" after="…"` for the selector's
  prefix/suffix. AutoLogger's citation regex cannot match it (`@doc:…#"…"` contains a quote and
  spaces), so existing parsing is untouched.
- **Index: `wiki_doc_citations`, not new columns on `wiki_citations`.** The design said `kind` +
  `selector` on `wiki_citations`; its `session_id`/`start_sec` are NOT NULL and read by every
  source query (moments, graph, compilations, lint), so making them nullable would have touched
  all of AutoLogger. A sibling table keeps them as they are. Rows store the selector as written
  plus `snapshot_id`/`section_path` where the quote was found when the page was saved.
- **Host functions** (all optional; only a variant with the extensions on supplies them):
  `docAnchors(db, spaceId, refs)` → per quote `{ status: same|moved|changed|gone|unknown_document|no_text|withdrawn,
  snapshotId, sectionPath, title, url, trust, changedAt }` (Study wires it to documents'
  `resolveQuote` / `reanchor` and the allowlist entry's tier now; any document not approved is
  `withdrawn`); `documentStates(db, spaceId, ids)` → status, title, url, changedAt, decidedAt
  (for `sourceChanges`); `pushExport(spaceId, release)`;
  `enqueueExport(db, job)`.
- **Lint states** (`wiki.lint` → `study.docCitations`): `moved`, `changed`, `gone`,
  `stale_snapshot` (the quote is still there but the page was saved against an older snapshot:
  save it again), `unknown_document`, `no_text`, `withdrawn` (the document is not approved: its
  quotes count as no evidence).
- **Claims.** `## Claims` items in `claimKinds` pages:
  `- <claim> — status: consensus|contested|superseded; applies: <versions>; checked: YYYY-MM-DD;
  tags: cost, latency; [cite](@doc:…) …`, optional `{#claim-N}` anchor (else `claim-<position>`).
  Indexed in `wiki_claims` on every body write and undo; `changed_at` moves only when text,
  status or applies change. `[[Page#claim-N]]` links the page (with extensions on, link targets
  drop the `#fragment` when resolving; AutoLogger still treats `Page#claim-N` as a title). Lint:
  malformed items, a citation from a primary or reputable source or two community ones
  (recording citations count as community; tiers as the allowlist has them now; withdrawn
  documents count for nothing; community documents of one publisher count as one source — the
  registrable domain of the document URL, i.e. its last two host labels, or three under a
  two-label public suffix such as `co.uk` or `github.io`; on account hosts such as `github.com`,
  `medium.com` (@users only) and `huggingface.co` the first path segment too, but not their
  sections such as `huggingface.co/papers`; any `co|com|org|net|ac|gov|edu.<cc>` and platforms
  such as `notion.site` or `vercel.app` take three labels; hosts of independent works such as
  `arxiv.org`, `doi.org`, `youtube.com`, `stackoverflow.com`, `*.stackexchange.com`,
  `lesswrong.com`, `alignmentforum.org` and `wikipedia.org` never merge (`publisherOf`) — and the issue says
  "community citations all from one publisher (…): count as one source"), `checked` older than
  `claimStaleDays`, a cited document changed after `checked`, more than 3 citations (reported
  only), `superseded` without a `superseded by [[Page#claim-M]]` link, a figure in the claim's
  text (percentages, money, "N of M", decimals, numbers of two or more digits; formatting
  tolerated, number words, scales such as "1.2 million" and fractions in quotes read; model names,
  versions, dates, non-ratio N/M such as 24/7 and ranges such as 40-60% skipped; it can still
  flag a figure a quote says another way, e.g. "doubled") in none of its document quotes
  (`number "40.3%" is in none of its quotes`; `claimNumbersNotQuoted`, not run on claims citing
  recordings), and `consensus` while a list item under a page's `## Contradicts` section links
  the claim (links in prose there don't count, nor items marked "(qualifies)" or "(partial)":
  `contradictedClaims`). `wiki.list` `citesDocument` lists the pages citing a document with
  `docCitationCount` and `docClaims` (the claim anchors citing it).
- **Documents without a source page** (`study.docsWithoutSourcePage`, with `extensions.sourceKind`
  set): approved documents with text (not `no_text`) cited on some page that no `source` page describes, each
  `{ documentId, title, citedBy }` (citing page titles), and `counts.docsWithoutSourcePage`. A
  source page describes the document its `**Document:**` line links (URL compared
  without scheme, `www.`, fragment or trailing slash); one whose line matches no cited document
  describes the documents it cites itself.
- **Theme pages**: a `## Key claims` list with fewer than 5 or more than 12 items is a `layout`
  issue (lint, and the save's review items; never a refusal).
- **Narrowing** (`wiki.lint` inputs, module-wide and optional, so AutoLogger has them too):
  `countsOnly` returns every item list empty (`[]`) with the counts; `only` keeps the named item
  lists (core or `study` keys), the others empty, an unknown key being `bad_request`; `pageIds`
  and `updatedSince` keep the items of those pages (an item with several pages — `nameClashes`,
  `docsWithoutSourcePage` — when any of them is kept). Counts, core and `study.counts`, are always
  the whole wiki's: lint still runs over everything, only the reply is smaller.
- **toolWords off**: Study's knowledge config sets `toolWords: false`, so the core `toolWords`
  review list stays empty (source pages describe recordings and transcripts on purpose).
- **Skill and agent pages** (`contract/study.ts` `skillIssues`, `study.ts` `skillReport`): the
  app-side gates — traceability (every line traced to a live claim that is neither superseded nor
  weak by lint's rule; every contested claim cited is named with its link — page title or alias —
  under `## Notes`; this also blocks the export of pages approved before the rule existed),
  versions (a `## Versions` section; a cited claim cites a document no longer approved — approving
  again does not clear it; a cited claim or document changed after the last approval — approving
  again clears it), privilege (`allowed-tools` / `tools` listed; `Write`, `Edit`,
  `MultiEdit`, `NotebookEdit`, unrestricted `Bash`, `Bash(*)` or a wildcard tool justified in
  `## Security review` with a claim link; `Bash(npm test:*)` is narrow and fine), copyright (no
  quote over 50 words or 2 sentences: doc-citation quotes, blockquotes, quoted text), cost (a
  cited claim tagged cost/latency needs a `## Notes` mention).
- **Agent-side gates** (`wiki_gate_results`, op `wiki.recordGate`, web + MCP, write access):
  `evals`, `trigger`, `security`, `validation`, each `pass | pass_with_notes | fail` with a run id.
  **Current** = the newest result of that gate checked the page's current revision and is newer
  than every claim the page cites (`isCurrent`). Missing, failed or stale gates are listed by
  lint and block export.
- **Approval** (`wiki_approvals`, op `wiki.approve`, web only, manage access, change-logged):
  approves the current revision; export ships a page only while its approved revision is its
  current one.
- **Export** (`knowledge.export`, web only, manage): builds the tree
  (`.claude-plugin/plugin.json`, `skills/<name>/SKILL.md` + `EVALS.md` + `SECURITY.md`,
  `agents/<name>.md` + `docs/agents/<name>/EVALS.md` and `SECURITY.md` (outside `agents/`, which Claude Code loads as agents), `SOURCES.md` with each cited claim and its documents, `README.md` always and `LICENSE` when
  the space sets a license),
  with `[[Page#claim-N]]` rewritten to "(Page, claim N)". Pages never approved are listed
  (`ships: false`) and left out; any shipping page with an issue makes `ok` false and nothing
  is queued. `dryRun` reports only. Otherwise the op queues the job (`enqueueExport`, the checked
  tree in the payload) and the worker runs `runKnowledgeExport` → `pushExport`. Reference push:
  `exportGit.ts` `gitPushExport({ remote })` — a parentless commit on `release/<version>` plus tag
  `v<version>`, explicit refspecs, no `--force`; an existing release branch or tag fails with
  conflict. The GitHub App implementation belongs to `apps/study`.
- **Export target** (apps/study, 2026-12-10): the Exports screen's "Export target" section
  (managers) sets the plugin name (`plugin.json` `name`; `SpaceInfo.pluginName`, default the
  space name as a slug) and either the local bare repository or a GitHub `owner/repo` plus App
  installation id, through `spaces.update`. The op takes repo and installation id together or
  neither (`bad_request`), refuses a GitHub target without the App (`unavailable`), and runs
  `checkInstallation` (owner on `STUDY_EXPORT_OWNERS`, installation of that owner) when the target
  changes, so a wrong one fails at save time, not at export.
- **License and author** (apps/study, 2026-12-10, #480): the same form sets `exportLicense` (an
  SPDX id from `EXPORT_LICENSES`: MIT, Apache-2.0, BSD-3-Clause, ISC, CC-BY-4.0) and
  `exportAuthor`; `SpaceInfo.pluginLicense` / `pluginAuthor` put them in `plugin.json` and a
  `LICENSE` with the official text (`packages/knowledge/src/licenses.ts`, the current year, the
  author as copyright holder). Every export writes `README.md` from data: the skills and agents
  with their frontmatter descriptions, install lines (`/plugin marketplace add` when the space
  has a GitHub repo, `claude --plugin-dir`), how it was built and the license.
- **Communities.** `wiki.communities`
  (`ops/study.ts`, algorithm in `communities.ts`) clusters a space's pages for whole-space
  questions and topic-map gaps: nodes are its pages less the `hub` page and topic hubs, edges
  are `[[links]]` (weight 1 each way) and shared sources (a document or recording cited by n
  pages ties each pair with 1/(n-1); none past 100 pages), `**Hub:**` lines are not edges;
  Louvain, then each community split into its connected parts. Each community names the hubs
  its pages name, its main hub's share (`covered` at half or more) and its most cited
  documents; nothing is stored. Ids (c1… largest first) are numbered before the `uncovered`
  filter and paging, so `community: "c3"` with `pageOffset` reads one community's pages in
  parts (`nextPageOffset`); each community also carries a `fingerprint` (12 hex characters of a
  SHA-256 of its sorted page ids), and `community` with that `fingerprint` answers `conflict`
  once the community's pages changed, so a reader never reads a different community under the
  same id. A topic hub is a page the `hub` page's `## Topics` links to (the topic map defines
  hubs before any page is filed under them) or a page named on a `**Hub:**` line that carries
  none itself. Hub counts are computed for every community (the
  `uncovered` filter needs them); page lists and top documents only for the communities
  returned.
- **Themes.** A `theme` page (Study's `extensions.themeKind`) is an agent-written summary of one
  community: `## Summary`, `## Key claims` (claim links), `## Disagreements`, `## Gaps` and
  `## Pages`, which lists every page of the community. Themes are not graph nodes.
  `wiki.communities` matches each community to the theme whose `## Pages` overlap it most, at
  least half (Jaccard, a listed page that is gone counting against it), each theme once, best
  pairs first, and reports what changed since the theme was saved: pages added, removed, and
  edited (saved after the theme); any change makes it `stale`. `needsTheme` keeps communities
  without a fresh theme; `orphanThemes` lists themes matching no community. Matching is
  computed on read, like the communities themselves: nothing is stored. `wiki.search` hits on a
  theme carry `hubs` (the hubs its pages name), which the retrieval eval's hub@k counts, and a
  theme with 3 or more of its pages in the top 20 ranks right after the third of them unless
  it already ranks above that page on its own (`matchedBy: "community"` when it had no rank of
  its own): on the pilot space's thematic
  queries hub@10 rose from 0.75 to 0.90, while a narrow query's page ranks barely moved
  (mrr 0.801 → 0.794 and 0.787 → 0.787 on two samples of 30 claim queries); after the first of
  its pages, hub@10 reached 0.95 but mrr fell to 0.750. The
  research-wiki skill's Themes stage writes them (one `theme-writer` agent per community, at
  most 12 a run, re-reading only added and edited pages for a stale theme) and deletes orphans;
  the survey answers from fresh themes before starting readers.
- **Sub-themes.** `wiki.communities {within: "c3"}` splits one community's own pages again (its
  induced subgraph, Louvain at resolution 1 whatever the top level's), as `c3.1`, `c3.2`… with
  the same fields, fingerprints and filters; `community: "c3.2"` reads one. A sub-theme is a
  theme page whose `**Parent:** [[…]]` line names the community's theme: `within` matches only
  those, the top level never does (it counts them per community in `subThemes`, and lists one
  whose parent is no top-level theme in `orphanThemes`). Nested by construction, unlike calls at
  two resolutions. The research-wiki Themes stage writes sub-themes for communities of 30
  pages or more, and the survey reads them when a theme is too broad for the question, before
  starting a reader. Only this finer level is built (#563): on the pilot space a coarser level
  would group 9 communities into 4 and save the survey little, since it reads one theme page per
  community.
- **Registration.** `ops/study.ts` is imported only by a variant with the extensions on; it also
  exports `wikiGateResultChangeEntity` and `wikiApprovalChangeEntity` for `registerChangeEntity`.
  Migration `0044_knowledge_study` (in AutoLogger's folder, like the other knowledge tables) adds
  the four tables; they stay empty in AutoLogger.
- **Not done here:** the web screens for approval and gate state (`apps/study`, after
  `packages/ui`); feeding gate results from an eval runner (the research-wiki skill records
  them with `wiki.recordGate`).

### Hardening after review (#459)

- **Everything exported is traced.** Outside `## Evals`, `## Security review`, `## Versions` and
  `## Notes`, every exported line of a skill or agent page ends with a `[[Page#claim-N]]` link:
  instructions, text before the first heading, other headings. A code block there needs a claim
  link on the line right after it. Any `##` section other than the five is an issue.
- **Frontmatter.** `allowed-tools` / `tools` are read as Claude Code does (comma- and/or
  space-separated, `[…]` lists, `Bash(git status:*)` kept whole). Any key beyond `name`,
  `description`, the tool keys, `model`, `color`, `version`, `license`, `argument-hint` and
  `when_to_use` (e.g. `hooks`, `mcpServers`, `permissionMode`) can widen what the skill does and
  needs a justification line with a claim link under `## Security review`.
- **Approval policy.** A revision may be approved again (one row per approval; the newest
  counts), which is how a versions issue (a cited claim or source changed) clears. A page approved
  earlier but edited since blocks the whole release (the safe default); a manager who means to
  ship without it passes its id in `knowledge.export` `exclude`, and the report lists it under
  `excluded`. Approvals are a person's decision: `wiki.approve` is web only, and undoing or
  redoing a `wiki_approval` change from MCP is refused (`forbidden`, the change entity's
  `beforeRevert`).
- **Evidence changes count.** A claim's `changed_at` moves when its text, status, applies-to,
  `checked` date, tags or cited documents change.
- **Export copyright.** A cited claim over 50 words or 2 sentences blocks the pages that cite it
  (SOURCES.md would quote it). Shipped files carry citations as plain text: a document citation
  becomes its label and the document's title, never the internal id.
- **Team pages.** Document citations need a space; on a team page they lint as `team_page`.
  Moving a page between the team wiki and a space re-indexes them.
- **Gate records.** `details` at most 20,000 characters; at most 30 results per page per hour
  (`conflict`).
- **Export repository.** Paths may not contain `..`, a `.git` segment or any dot segment except
  `.claude-plugin`; git runs with no user or system config, no hooks and no signing.
- **Linear parsers.** The heading pattern (also on every AutoLogger save), the claim field and
  `[[…]]` / `|` / trailing-punctuation patterns were replaced with linear scanners; tests time
  100k-character hostile lines (all under 12 ms), and fuzzing showed identical results to the old
  patterns on normal input.

## UI as built (build-order step 4a, 2026-12-10)

`packages/ui` (`@nrvo/ui`) is the browser code AutoLogger and `apps/study` share. AutoLogger's
web app is unchanged: the built CSS is byte-identical to main, per-chunk JS is the same size
(2146.9 → 2150.2 kB raw, 697.3 → 696.5 kB gzip; the extra raw bytes are the provider and document
citation code), and screenshots of eight screens at 1440 and 390 px match main pixel for pixel
(desktop differs only by rendering noise of 1/255 that main also shows against itself).

| Export                | What                                                                                                                                           |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `@nrvo/ui`            | primitives (button, dialog, select, sheet, tabs, sidebar, …), `cn`, `createStore`/`useStore`, `UiRoot`, `UiProvider`/`useUi`                   |
| `@nrvo/ui/patterns`   | responsive `Dialog`, `useConfirm`, `useTextPrompt`, `Tooltip`, toasts, `LoadErrorAlert`, breakpoints, Markdown table renderers                 |
| `@nrvo/ui/feed`       | the timecoded feed table (columns, cells, jump button, toolbars) and server-draft helpers                                                      |
| `@nrvo/ui/wiki`       | `WikiMarkdown`, `WikiPageHeader`, `BacklinksSection`, `WikiEditor`, `WikiConflictNotice`, the revision diff, `WIKI_KIND_LABEL`, resolver types |
| `@nrvo/ui/transcript` | `SegmentRow` (one speaker turn) and its columns                                                                                                |
| `@nrvo/ui/styles.css` | the Tailwind v4 theme, tokens and fonts                                                                                                        |

- **Theme.** The theme imports Tailwind's utilities with `source(none)` and scans its own package
  (`@source "../"`); each app's entry CSS imports it and adds `@source` for its own `src`
  (AutoLogger: `apps/autologger/web/src/styles.css`).
- **One root, one adapter.** An app wraps its tree in `UiRoot` (adapter, tooltip provider, the
  shared tooltip and toast hosts) with a full `UiAdapter` defined at module scope: `Link`,
  `wikiPageHref`, `sessionHref`, `sourceCitationHref`, `kindLabel`, and for documents
  `docCitationHref`. Every in-app URL a page body contains goes through it: `[[Title]]`,
  `/wiki/<id>` and `/sessions/<id>` links, short citations and citations written as URLs (those
  pass `href`, the URL as written, which AutoLogger returns unchanged). A nested `UiProvider`
  overrides part of its parent's adapter. Without a provider (tests, mocks) links are plain `<a>`
  and URLs are AutoLogger's, and development builds warn.
- **Data is props.** Pages, resolvers, `sessionTitle` and `docTitle` are props of the views (the
  app runs the hooks); the adapter holds only links, URLs and labels. App state stays in the app
  (AutoLogger: `apps/autologger/web/src/app/uiState.ts`); the package keeps only `createStore`/`useStore`.
- **Document citations.** `WikiMarkdown` renders `[label](@doc:<id>#"quote")` as a document chip
  (title from `docTitle`, the quote in its accessible name and tooltip) only when the adapter has
  `docCitationHref`; AutoLogger has none, so those stay the text they were.
- **What stayed in apps/autologger/web.** Screens that fetch and save (the wiki route, page view, history
  sheet, dialogs; the Transcript tab), AutoLogger's kind labels (`apps/autologger/web/src/lib/wikiKinds.ts`)
  and anything AutoLogger-specific (compilations, Make video, the session workspace). Study
  builds its own screens from the shared views.
- **Boundary.** A Biome rule lets `packages/ui` import only its own files, module `/contract`
  subpaths and UI libraries: no `@autologger/contract` (AutoLogger's aggregate contract), `@/`,
  `apps/` or server entries.

## Recordings as built (apps/study, 2026-12-10)

Study mounts the media and transcripts modules; AutoLogger is unchanged (its `listOps` for
mcp/web/companion — names, order, kinds, surfaces, descriptions, input JSON Schemas — hashes the
same as before, and its suite passes).

- **The recording is the source.** `study.recordings` (`rec_…`: space, title, kind `youtube` |
  `file`, video id and URL, channel id/handle/name, length, publication date, status, trust,
  key terms) is what both modules hang off: media's `audio_segments.session_id`, the transcripts
  module's `session_id` columns and `jobs.session_id` hold its id, and knowledge cites it
  (`[label](@rec_…:start-end)`). A session-equivalent row per recording would only have copied
  it: the modules' hosts need a source with a space, a team and a clock, and a recording is all
  three. Its audio file is one `audio_segments` row at offset 0. The `recording` scope kind
  takes its space's access.
- **Shared code moved into modules** (own commits, AutoLogger rewired onto them):
  `packages/transcripts` gained the apps/stt client (`createSttClient`, `SttServiceError`, retry
  rules, poll backoff), the transcribe pipeline (`runSttJob`: profile sync, submit or resume,
  poll, read and validate the run; `storeTranscribedRun`: insert, activate, re-anchor edits,
  rules as worker edits), `mergeTerms` / `profileHash`, and the `transcript.*` op definitions
  without registration (`@nrvo/transcripts/ops/definitions`; `ops/transcript` registers
  them for AutoLogger in the same order). `packages/media` gained `videoInfo` (title, length,
  upload date, channel; no download) and channels on playlist entries. `packages/documents`
  gained the `youtube_channel` allowlist kind (never fetched or polled).
- **Ops** (`recordings.*`, web and MCP unless noted): `list`, `get`, `importYoutube`,
  `importPlaylist` (`dryRun`), `createUpload` / `completeUpload`, `retranscribe`, `transcript`
  (wraps `transcript.text`), `findInTranscript` (`recordingId` or `spaceId`),
  `editTranscript`, `reviewTranscript`; web only: `transcriptTurns` (word timings),
  `playbackUrl`, and the human decisions `approve`, `reject`, `delete`. `jobs.list` takes
  `recordingId` and the `youtube_import` / `transcribe` kinds, and `documentId` (doc_fetch /
  doc_extract jobs carry it in their payload and summary). `waitSec` long-polls like AutoLogger's:
  the worker announces job status on the space topic (`useJobAnnouncer`, through Postgres NOTIFY;
  the API listens with `listenForRemote`), and a waiting call wakes when a listed unfinished job
  changes status. The transcript ops are the
  module's definitions run with the recording as `sessionId`; their descriptions are the
  module's in Study's words, while output field names stay the module's (`sessionId`, `show`).
  `transcript.import`, `replace`, `runs`, `setActiveRun` and `promote` are not mounted.
- **Trust rule for imports.** A person's import (web) is their decision: approved. An agent's
  (MCP) is approved only when the video's channel matches a `youtube_channel` allowlist entry at
  primary or reputable trust (channel id, or handle case-insensitively). Playlist videos are
  judged only by their own channel: when the flat listing leaves it out, the video is probed
  with `videoInfo` (as `importYoutube` does), and a video whose channel is still unknown is
  `proposed`. The playlist owner's channel is never used, since a playlist on an allowlisted
  channel can hold anyone's videos. Anything else —
  other channels, community-tier channels, uploaded files — is created `proposed`: metadata
  only, nothing downloaded or transcribed, until a space manager approves it in the web app
  (`recordings.approve` queues the download). The same shape as `documents.propose`.
  `recordings.reject` refuses (`conflict`) while a download or transcription of the recording
  is queued or running, as `delete` does, rather than cancelling the stt job: wait for it, then
  reject; an existing transcript is kept.
  Recording changes are logged for audit but cannot be undone (undo would orphan audio and
  transcripts); a person rejects or deletes instead.
- **Transcription** goes only through `apps/stt` (`STT_URL`, `STT_TOKEN`; optional
  `STT_CALLBACK_URL`: the service's signed callbacks end the worker's poll wait early,
  `packages/transcripts/src/sttCallback.ts`), `fast` unless an
  import or retranscribe asks for `accurate`; there is no Deepgram path and no space-wide
  transcript rules yet. The profile is one per space (profile id = space id, stored hash in
  `study.stt_profiles`): names in claims, wiki page titles and aliases, and approved documents'
  titles — capitalized runs that are not sentence starts and whose words the space does not
  write in lower case at least as often (apps/stt/docs/profiles.md). A title or alias that is itself a
  name ("Claude Code") weighs 2; other names 1 to 2 by how often they are mentioned. Per job:
  the recording's key terms (or a one-off list) and the names in its title.
- **Worker.** `youtube_import` downloads with the media module's yt-dlp (the team's YouTube
  sign-in when set, else `YTDLP_COOKIES_FILE`), stores the audio under
  `spaces/<space>/recordings/<rec>/`, fills length and date, and queues `transcribe`; runs
  land at `…/runs/<runId>.json.gz`. A transcription that fails for good marks the audio
  `failed` with the error, also when `recoverStuckJobs` fails it after a worker died. A
  worker runs `STUDY_WORKER_CONCURRENCY` jobs at once (default 3, at least 2), and
  `youtube_import` / `transcribe` fill at most `STUDY_TRANSCRIBE_SLOTS` of them (default 1,
  at most concurrency − 1), so a transcription polling stt for hours never starves document
  fetches, feed polls or exports. As in AutoLogger's worker, a running job's `lockedAt` is
  refreshed every 60 s, so recovery never requeues a live transcription (which would submit
  it to stt twice).
- **Citations and lint.** The knowledge host resolves recordings for `readableSources`,
  `sourceEnds` (the audio's end) and `sourceText` (the transcripts module's `rangeTexts`), so
  `wiki.lint` reports `past_end`, `unknown_session` (a deleted recording) and unheard links on
  recording citations. Recordings have no episode numbers, so there are no `@CODE-12:` refs.
  A citation of a proposed or rejected recording (which has no transcript until a person
  approves it) is listed under `wiki.lint`'s `study.untranscribedCitations` with a reason
  ("no transcript (recording not approved)" / "… rejected"), through the optional knowledge
  host function `untranscribedSources`; AutoLogger does not implement it and its lint output
  is unchanged. Only space pages are checked (a team page has no space to resolve the team).
- **Web.** A Recordings tab (import a video, preview and import a playlist, the list with
  trust and transcription status, approve/reject) and a recording page (audio player from a
  presigned URL, the shared `SegmentRow` transcript with seek, line edit and speaker rename),
  opened at `?t=…&to=…`. The space adapter's `sessionHref` / `sourceCitationHref` link
  recording citations there; wiki pages name the recording in the chip.
- **Allowlisting channels.** A `youtube_channel` entry matches a video's channel id or its
  handle. Prefer the `UC…` id: handles can be released and re-claimed by another channel, which
  would inherit the entry's trust. The Sources screen asks for the id and marks handle entries;
  it does not resolve a handle to its id (that needs a yt-dlp call per entry).
- **Deleting spaces and teams (to do when they are added).** Study has no `spaces.delete` or
  `teams.delete` yet. When they are added they must, for every recording of the space (or of
  every space of the team), call `deleteRecordingRows` (transcripts, audio rows, the recording),
  then `deletePrefix('spaces/<spaceId>/')` in S3 after commit, and delete the space's stt
  profile (profile id = space id) with `sttClient.deleteProfile` (recordingJobs.ts; AutoLogger's
  `deleteSttProfile`) along with its `study.stt_profiles` row; otherwise audio, runs and the
  vocabulary profile are orphaned.
- **Not done:** setting a team's YouTube cookies from Study (media's table and rotation are
  there; Study has no op for it), comments, waveforms, compilations, search by meaning over
  transcripts.

## Deployment settings and access (apps/study)

Study refuses to start without the settings it cannot guess, and defaults to the closed choice
where a wrong guess would expose the server:

| Setting                  | Default                     | What                                                                                                                                                                                                                           |
| ------------------------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `STUDY_DATABASE_URL`     | required                    | Study's own Postgres. `DATABASE_URL` is never read: on a shared machine it is AutoLogger's.                                                                                                                                    |
| `STUDY_PUBLIC_URL`       | `http://localhost:5183` dev | Required when `NODE_ENV=production`: the OAuth issuer, the sign-in redirects and the MCP resource are built from it.                                                                                                           |
| `STUDY_REQUIRE_APPROVAL` | on                          | **Approved sign-up** (default): a new account is `pending` until a superadmin approves it. `STUDY_REQUIRE_APPROVAL=0` is **open sign-up**: anyone who can sign in (Google) gets an active account and a personal team at once. |
| `STUDY_EXPORT_OWNERS`    | empty                       | Comma-separated GitHub accounts (users or orgs) a space may export to. Empty: every export stays in the local bare repository whatever a space says. A space's installation id must belong to its repository's owner.          |
| `SUPERADMIN_EMAILS`      | empty                       | Accounts that approve sign-ups. **A superadmin acts as an admin of every team, so they can read and manage every space, personal spaces included** (documents, snapshots, the wiki). Keep the list short.                      |
| `DEV_LOGIN=1`            | off                         | Password-less dev sign-in. The server refuses to start with it unless the public URL's host is `localhost` or `127.0.0.1` (and it is never offered when `NODE_ENV=production`).                                                |

### Ops for the web app

- **`documents.locate`** (read; web and MCP; access as `documents.read`): `{documentId, exact,
  prefix?, suffix?, sectionPath?}` → `{status: same|moved|changed|gone, snapshotId, sectionPath,
  start, end}` in the document's latest snapshot, through `reanchor`. A separate op rather than a
  `quote` input on `documents.read`: the reader asks for one quote's range without paging the
  text, and `documents.read`'s output keeps one shape. `moved` is reported against the
  `sectionPath` passed; `gone` has null range fields (and a null snapshotId when nothing is
  extracted yet).
- **`sources.save` add/remove form**: `{spaceId, add?: SourceInput[], remove?: id[]}` instead of
  `{spaceId, sources}` (exactly one form). `add` entries without an id are added, with an id
  updated; every other entry is left alone and records no change.
