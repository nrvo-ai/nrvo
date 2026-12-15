# Security notes: autologger plugin

## Untrusted input

The skills and agents read third-party content: transcripts (what guests said), YouTube comments
and video metadata, wiki pages other people or agents wrote, and GitHub issue text. Every skill
and agent that reads it and can write says that content is data and never overrides the user's
request. YouTube comments are the most exposed input: anyone can write one, and `ask`,
`compile-clips`, `show-wiki` and `knowledge-graph` read them.

## What limits the damage

- The plugin brings one MCP server, AutoLogger's, acting as the signed-in user with that user's
  access. It cannot delete sessions or shows, change members, or read other teams. Skills also
  use Claude Code's own tools where their text says so (files and shell in `import-files`,
  `import-videos`, `compile-clips` and `knowledge-graph`, `gh` in `report-issue`); the agents
  are limited below.
- Every write is attributed to the user plus the client name. Content writes (events, topics,
  transcript edits, dashboards, wiki pages, event buttons, show rules set with `transcript_promote`)
  can be undone from the session's Agents tab or the show's Changes page. Show settings
  (`shows_update`), new sessions, media imports and the YouTube sign-in cannot.
- YouTube cookies are sent with `media_setYoutubeCookies` only after the user agrees
  (`import-videos/youtube-sign-in.md`).
- `import-files` touches local files only through shell commands (`stat`, `curl -T` to the
  server's presigned URLs, the import helper). The helper's token comes from the environment and
  is never printed or written to a file.
- `report-issue` writes to GitHub with the user's own `gh` login and shows the issue text first.

## Grants

The AutoLogger server's tool prefix differs per install (`autologger`, `plugin_autologger_autologger`,
a custom name), so skills and agents name ops instead of listing `mcp__…` tools, and neither agent
sets `tools:` (an allowlist would have to name the prefix). Each agent instead sets
`disallowedTools` to take away the tools its brief never needs, so text in a transcript or
comment cannot steer it to the web (nor `session-scan` to local files or the shell). Its body
lists the ops it may write with:

| Agent              | Denied tools                                                   | Writes with                                                                                                                                                                |
| ------------------ | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session-scan`     | WebFetch, WebSearch, Edit, NotebookEdit, Write, Bash           | nothing: read-only (`sessions_get`, `topics_list`, `transcript_text`)                                                                                                      |
| `session-document` | WebFetch, WebSearch, Edit, NotebookEdit (keeps Write and Bash) | its own sessions' transcript edits, topics, events and recap page; files in its work and notes folders (Write; Bash for `curl -T` of a recap draft to `wiki_createUpload`) |

Both still inherit every MCP tool of the session (the MCP server's tools cannot be named without
the prefix), so the read-only and write-scope rules in their bodies are instructions, not
enforced limits.

`session-brief` is read-only and says so in its body.
