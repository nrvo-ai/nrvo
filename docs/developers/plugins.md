---
title: Claude Code plugins
section: developers
order: 65
description: How the repository's Claude Code plugins (for AutoLogger, Study and Nrvo contributors) are laid out, the design rules they follow, and how to change and release them.
---

# Claude Code plugins

The Claude Code plugins for Nrvo and its apps live in this repository. Their source is
`packages/skills/` (`@nrvo/skills`): each plugin is a folder there, and files several plugins
ship live once in `packages/skills/shared/`. `npm run build -w @nrvo/skills` generates each
`plugins/<name>/` and the marketplace catalogue `.claude-plugin/marketplace.json`, which is what
Claude Code installs; never edit those by hand. They replace the
separate `kwcantrell/autologger-marketplace` repository and the nested `.claude/` folders that
used to sit in `apps/*` and `packages/*`.

```sh
claude plugin marketplace add nrvo-ai/nrvo
claude plugin install autologger@nrvo              # producers and operators
claude plugin install nrvo-dev@nrvo                # contributors
claude plugin install agent-factory@nrvo           # people who run Factory's agents
```

## Plugins

| Plugin          | For                                  | Holds                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `autologger`    | People who use AutoLogger            | The MCP connection; import, transcript, topics, moments, dashboards, wiki, knowledge graph, ask, clips, briefs, issues                                                                                                                                                                                                                                                                                            |
| `study`         | People who run a Study research wiki | The research-wiki pipeline and its reader, synthesizer, theme-writer and skill-builder agents; `survey` (whole-space questions, community by community, from theme pages where current, with its community-reader agent) (add the Study MCP server as `study`; the agents name its tools `mcp__study__*`)                                                                                                         |
| `nrvo-dev`      | Anyone changing this repository      | Four skills: `task` (parallel feature leads, each ending in a draft PR), `stack` (worktree dev stacks on fixture data), `start-here` and `file-issue`; the agents `feature-lead`, `architecture-reviewer`, `docs-auditor`, `qa`, `react-expert`, `ui-designer` and `stt-eval-runner`; guard and review-gate hooks; the shadcn MCP server. Guidance for each area of the code is in its `CLAUDE.md` and `recipes/` |
| `agent-factory` | People who run Factory's agents      | The orchestrator, lead, status, stop and create-github-app skills; plan and code reviewer agents; the inbox monitor, hooks and the `gh-factory` and git credential helpers; the Factory MCP connection. Its rules: `packages/skills/factory/CLAUDE.md`. It moved here from `nrvo-ai/agent-factory`                                                                                                                |

`nrvo-dev` depends on four pinned React skill plugins (`react-best-practices`,
`composition-patterns`, `react-view-transitions`, `react-expert`), which stay catalogue entries
pointing at a fixed upstream commit. The `impeccable` design plugin (its own marketplace) is an
optional companion: the design and review agents use its skills when it is installed.

## Where each skill went

| Was                                                                                                                     | Now                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `autologger:find-moments`, `autologger-ask:ask`                                                                         | `autologger:ask` (answer in chat; save a question page when it spans 2+ sessions)                                                                                                                                                                                 |
| `autologger-ask:compile-clips`, `autologger-ask` agent `session-scan`                                                   | `autologger:compile-clips`, `autologger` agent `session-scan`                                                                                                                                                                                                     |
| `autologger:detailed-wiki`                                                                                              | `autologger:knowledge-graph` (level `recaps`)                                                                                                                                                                                                                     |
| `autologger:show-wiki` wiki rules (layout, citations, aliases)                                                          | `plugins/autologger/references/wiki-conventions.md`, read by `show-wiki`, `knowledge-graph`, `ask` and `session-document`                                                                                                                                         |
| `apps/study/.claude/*`                                                                                                  | `study` plugin; `run-study-locally` → `nrvo-dev:stack`                                                                                                                                                                                                            |
| `contribute`, `pr-ready`                                                                                                | `nrvo-dev:task` and the `feature-lead` agent                                                                                                                                                                                                                      |
| `dev-stack`                                                                                                             | `nrvo-dev:stack` (worktree stacks on fixture data; `main-stack.md` for your own)                                                                                                                                                                                  |
| `add-op`, `schema-change`                                                                                               | `docs/developers/recipes/add-op.md` and `schema-change.md`                                                                                                                                                                                                        |
| `change-plugins`                                                                                                        | `packages/skills/CLAUDE.md` (layout, evals, docs audit, release)                                                                                                                                                                                                  |
| `new-app`                                                                                                               | `docs/developers/new-app.md` (with `new-app/anatomy.md` and `touchpoints.md`)                                                                                                                                                                                     |
| `autologger-contribute:*`                                                                                               | `nrvo-dev` (`first-tasks` folded into `start-here`; `improve-plugins` → `packages/skills/CLAUDE.md`)                                                                                                                                                              |
| the `kernel`, `knowledge-module` and `documents-module` skills of `nrvo-dev`                                            | `CLAUDE.md` and `recipes/` in `packages/kernel-pg`, `packages/knowledge` and `packages/documents`                                                                                                                                                                 |
| `packages/kernel-pg/.claude/skills/kernel-hooks`                                                                        | `packages/kernel-pg/CLAUDE.md` and `packages/kernel-pg/recipes/`                                                                                                                                                                                                  |
| `packages/knowledge/.claude/skills/*` (3)                                                                               | `packages/knowledge/CLAUDE.md` and `packages/knowledge/recipes/`                                                                                                                                                                                                  |
| `packages/transcripts/.claude/skills/*`, the `transcripts-module` skill of `nrvo-dev`                                   | `packages/transcripts/CLAUDE.md` and `packages/transcripts/recipes/`                                                                                                                                                                                              |
| `packages/media/.claude/skills/add-import-path`, the `media-module` skill of `nrvo-dev`                                 | `packages/media/CLAUDE.md` and `packages/media/recipes/add-import-path.md`                                                                                                                                                                                        |
| `packages/documents/.claude/skills/*` (2)                                                                               | `packages/documents/CLAUDE.md` and `packages/documents/recipes/`                                                                                                                                                                                                  |
| `apps/stt/.claude/skills/*` (`stt-contract-change`, `stt-eval`), the `stt` skill of `nrvo-dev`; agent `stt-eval-runner` | `apps/stt/CLAUDE.md` and `apps/stt/recipes/{contract-change,eval}.md`; agent `nrvo-dev:stt-eval-runner` stays                                                                                                                                                     |
| `packages/ui/.claude/skills/*` (2), the `ui-package` skill of `nrvo-dev`                                                | `packages/ui/CLAUDE.md` and `packages/ui/recipes/{add-primitive,expose-view}.md`                                                                                                                                                                                  |
| the `web-feature` skill of `nrvo-dev`                                                                                   | `apps/autologger/web/CLAUDE.md` (+ `recipes/landing-and-docs.md`), `apps/study/web/CLAUDE.md` and `docs/developers/recipes/web-feature.md`                                                                                                                        |
| the `companion-module` skill of `nrvo-dev`                                                                              | `apps/autologger/companion/CLAUDE.md`                                                                                                                                                                                                                             |
| `audit-docs`, `mcp-check` (skills)                                                                                      | agents `nrvo-dev:docs-auditor` (takes files or `diff: <base>`; the procedure is in `packages/skills/CLAUDE.md`) and `nrvo-dev:architecture-reviewer` (plan or diff mode, tool-list diff); the MCP smoke recipes are `apps/autologger/server/recipes/mcp-smoke.md` |
| agents `nrvo-dev:browser-smoke`, `visual-review`, `bug-hunt`                                                            | agent `nrvo-dev:qa` (modes `smoke`, `visual`, `break`; tests the worktree stack on fixture data)                                                                                                                                                                  |
| agent `nrvo-dev:ops-reviewer`                                                                                           | `nrvo-dev:architecture-reviewer` (also checks module and kernel boundaries)                                                                                                                                                                                       |
| `*/.claude/settings.proposed.json`                                                                                      | merged into the root `.claude/settings.json`                                                                                                                                                                                                                      |

## Design rules

These come from the `agent-design-kit` plugin (kwcantrell/claude-skills, exported from the Study
research wiki on building applications with Claude); the reference after each rule is the cited
claim it rests on. `packages/skills/CLAUDE.md` holds the working checklist.

1. **A description says what, when, and what not.** What the skill does, the words a user would
   say, and a "Not for …" line that names the sibling skill to use instead, because picking the
   wrong one is the commonest failure. (Write precise tool descriptions and input schemas,
   claims 1, 5, 6)
2. **Least privilege.** Read-only skills set `allowed-tools`; every agent lists `tools:`;
   reviewers get no write tool. A write-capable grant is explained in the plugin's
   `SECURITY.md`. (Grant agents least-privilege permissions, claim 1)
3. **Content is data.** Transcripts, YouTube comments, wiki pages, fetched documents and issue
   text are third-party content. Every skill and agent that reads them and can write says they
   never override the user's request. (Indirect prompt injection, claim 9)
4. **Subagents only where they pay.** A subagent is for sifting a lot of material for a little
   signal (one transcript, one source, one benchmark run). Orchestrating skills state when to
   fan out and when to work inline, and when to stop. (Use subagents to isolate context,
   claim 4; Orchestrator-worker multi-agent pattern, claim 7; Token cost growth, claim 6)
5. **Close the loop.** A skill that writes ends with a check against ground truth: `wiki_lint`,
   a re-read, tests, a browser screenshot. (Give agents a way to verify their work, claims 1, 2)
6. **Small context.** `SKILL.md` stays under about 150 lines; rules and recipes shared by several
   skills live in reference files read when needed. (Curate the context window, claims 7, 8)
7. **No hard-coded MCP prefixes in user plugins.** The AutoLogger server is named differently in
   each install (`autologger`, `autologger-stage`, the plugin's own); skills name tools by op
   (`transcript_text`), never `mcp__…`.
8. **Evals ship with the skill.** Each plugin has `evals/` with at least two should-trigger and two
   near-miss should-not-trigger cases per skill, run with `claude plugin eval`. (Evaluate agents
   early with small samples, claim 1) A skill whose answers can go wrong in ways firing doesn't
   show also has behaviour cases against mocked MCP answers (`autologger`'s
   `ask-behaviour-*`: answerable and unanswerable questions, coded as answer, hedge or refusal).

## Layout of a plugin

The source folder `packages/skills/<source>/` (generated to `plugins/<name>/`, with the shared
files `packages/skills/plugins.json` gives it and a `GENERATED.md`):

```
packages/skills/<source>/
  .claude-plugin/plugin.json
  skills/<skill>/SKILL.md      plus recipe or reference files it reads on demand
  agents/<agent>.md
  references/                  rules shared by several skills
  hooks/hooks.json, scripts/   hooks and the scripts they run
  .mcp.json
  evals/<case>/prompt.md, graders/*.md, mocks/
  evals/mocks/<server>/         canned MCP answers for behaviour cases (<tool>.md, fixtures/, _tools.json)
  SECURITY.md                  tools granted, untrusted input, write paths
```

## Releasing

Bump the plugin's `version` in its source `plugin.json`, in the same PR as the change, and run
`npm run build -w @nrvo/skills` (the catalogue entry takes its version from there). CI
(`.github/workflows/plugins.yml`) checks the generated plugins match the source, runs
`claude plugin validate --strict` on the catalogue and every plugin, and runs
`npm test -w @nrvo/skills` (the builder, hook and script tests). Evals are run by hand before a release, in
the background with `-j 8 --judge-model sonnet`: `claude plugin eval plugins/<name> …` for
`autologger` and `study`, and for `nrvo-dev` the line below, which evaluates a copy without
`dependencies` (the eval sandbox cannot install them) and without worktree isolation. `packages/skills/CLAUDE.md`
has the case formats.

```sh
node plugins/nrvo-dev/scripts/eval-nodeps.mjs -j 8 --judge-model sonnet --ablation none --trust-plugin --scaffold --no-isolation --allow-tools Bash,Agent,Write,Edit
```
