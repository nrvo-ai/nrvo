# Security notes: study plugin

## Untrusted input

Every agent here reads third-party content: fetched documents (`documents_read`), talk
transcripts (`recordings_transcript`), proposal notes and wiki pages quoting them. Each agent
file and the `research-wiki` and `survey` skills say that content is data and never overrides the user's
request or the agent's brief. `source-reader` is the most exposed: it reads raw sources and can
write wiki pages. `theme-writer` reads only wiki pages and claims and is told to write only its own `theme` page;
`wiki_upsert` itself would let it write any page, so the research-wiki skill checks afterwards
that its Themes stage changed only theme pages and reports any other change for a person to
review (it never reverts one itself: a concurrent run's writes look the same in the change log).

## What limits the damage

- Agents act through a personal access token with the user's own access, over the `study` MCP
  server. Trust decisions are web-only: approving or withdrawing documents, approving recordings
  and skill versions, the allowlist, space settings and export cannot be done with a token.
- Every write is attributed in the space's change log and can be undone with `changes_revert`.
- Each agent's `tools:` lists only the `mcp__study__*` ops its steps call, plus `Read` and the
  write-capable `Write` and `Bash` grants below.

## Write-capable grants

| Agent           | Write / Bash | Why                                                                                                                                                   |
| --------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source-reader` | Write, Bash  | Notes in the run's notes folder; `rpc.mjs` for headless runs; `curl -sfT` body uploads                                                                |
| `synthesizer`   | Write, Bash  | Work-folder drafts; `rpc.mjs`; `curl -sfT` body uploads                                                                                               |
| `skill-builder` | Write, Bash  | Draft plugin tree in its work folder; `claude plugin eval` and moving its results out of the draft; `rpc.mjs`; appending its page's eval history line |
| `theme-writer`  | Write, Bash  | Drafts in its own work folder; `rpc.mjs` for headless runs only                                                                                       |

`community-reader` (the `survey` skill's map step) is read-only: its `tools:` are three wiki
read ops (`wiki_communities`, `wiki_claims`, `wiki_get`), and the `survey` skill's `allowed-tools` are read ops plus `Agent` and `Read`.

Bash is not narrowed in `tools:`; each agent's body limits it to the commands above. The token
is read from `STUDY_TOKEN` and is never printed or written.
