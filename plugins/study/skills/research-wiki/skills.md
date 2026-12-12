# Skill and agent pages, evals and gates

The body of a `skill` or `agent` page **is** the SKILL.md or agent `.md` that ships, frontmatter
included. Export strips `## Evals` and `## Security review` into side files and rewrites
`[[Page#claim-N]]` to "(Page, claim N)". What lint enforces (`wiki_lint` → `study.skills`):

- **Traceability.** Every line outside `## Evals`, `## Security review`, `## Versions` and
  `## Notes` — the instructions, any text before the first heading, other headings — ends with a
  `[[Page#claim-N]]` link to a live claim that is neither superseded nor weak (it needs a
  primary or reputable citation, or two community ones). Every `contested` claim cited is named
  under `## Notes` with its `[[Page#claim-N]]` link and how the skill handles the disagreement. A
  fenced code block there needs a claim link on the line right after it. No `##` sections besides
  the five.
- **Versions.** `## Versions` names the models, SDKs and APIs targeted (e.g. `Claude Sonnet 4.x,
  Anthropic TypeScript SDK 0.6x, Messages API 2023-06-01`), taken from the cited claims' `applies`.
  A cited claim that cites a withdrawn document is a versions issue until the claim is re-sourced
  (approving does not clear it); so is a cited claim or source that changed since the page's
  approval (re-check it and approve again).
- **Least privilege.** `allowed-tools` (skill) or `tools` (agent) listed explicitly and minimal.
  `Write`, `Edit`, `MultiEdit`, `NotebookEdit`, unrestricted `Bash`, `Bash(*)` or any wildcard
  needs a justification line under `## Security review` ending in a claim link; prefer narrow
  forms such as `Bash(npm test:*)`.
- **Power keys.** Any frontmatter key beyond `name`, `description`, the tool keys, `model`,
  `color`, `version`, `license`, `argument-hint`, `when_to_use` (e.g. `hooks`, `mcpServers`,
  `permissionMode`) needs a justification line with a claim link under `## Security review`.
  Avoid them unless a claim requires one.
- **Copyright.** No quote over 50 words or 2 sentences anywhere on the page.
- **Cost.** A cited claim tagged `cost` or `latency` needs a mention in `## Notes`.
- **Gates** `evals`, `trigger`, `security`, `validation`: each recorded for the current revision
  and newer than every cited claim. Then **approval** by a person in the web app.

## Template

```
---
name: <kebab-case>
description: <what it does and when to use it, in the words a user would say: "Use when …">
allowed-tools: Read, Grep, Glob
---

## Instructions
- <one imperative instruction> [[<Practice>#claim-1]]
- <…> [[<Pattern>#claim-3]]

## Evals
- `should-trigger-<case>`: <prompt> → expects <behaviour>
- `should-not-trigger-<case>`: <prompt> → the skill does not fire
- `<behaviour-case>`: <prompt> → <what a passing answer does / avoids> (from [[Practice#claim-1]])

## Security review
- Untrusted input reaching tools: <…>
- Secrets: <…>
- Permissions: <tools and why>; <justification for any write-capable tool> [[<Risk>#claim-2]]
- Exfiltration paths: <…>
- Dependencies: <pinned / none>
- Result: pass | pass with notes — <notes>

## Versions
- <models / SDKs / APIs and dates>

## Notes
- Cost/latency: <for each cited claim tagged cost or latency>
- Open questions, contested claims relied on and why
```

An agent page is the same with `tools:` (and optional `model`) in place of `allowed-tools`.
Write no `#` title: lint needs every heading to end in a claim link, and validation flags a
cited title; the frontmatter `name` and `description` name the skill.

## Eval cases

Write cases from the claims: each instruction gets at least one behaviour case whose grader
checks what the claim says to do (or avoid). Add at least two should-trigger and two
should-not-trigger cases (near-misses, not unrelated prompts). Keep them in the page's
`## Evals` (one line each, as above) and materialize them in the work folder for the run:

```
<work>/plugin/.claude-plugin/plugin.json        {"name": "<space code, lower case>-draft", "version": "0.0.0"}
<work>/plugin/skills/<name>/SKILL.md            the saved page body without Evals and Security review,
                                                [[Page#claim-N]] rewritten to "(Page, claim N)" as export does
<work>/plugin/evals/<case>/prompt.md            frontmatter: max_turns, allowed_tools, runs (3 for behaviour
                                                cases, 1 for trigger cases), tags; body: the prompt
<work>/plugin/evals/<case>/graders/<grader>.md  frontmatter type: llm (body: PASS/FAIL criteria) |
                                                tool_used (tool: Skill, input_match: '"skill"\s*:\s*"(?:[\w-]+:)?<name>"';
                                                min: 0 and max: 0 for should-not-trigger) | regex
```

(For an agent: `agents/<name>.md`.) Run from the work folder:

```
claude plugin eval ./plugin --ablation none --json results.json
```

The first run in a new folder asks to confirm trust, which blocks a non-interactive run: add
`--trust-plugin` only when you wrote every file of the draft and it has no `hooks` or
`mcpServers`. Check `claude plugin eval --help` if a flag is refused. Results land in
`plugin/evals/results/<timestamp>/` (`aggregate-result.json`, `report.html`); after each run,
move them out of the plugin tree (`mv plugin/evals/results results-<run>`, from the work
folder) so `<work>/plugin/` holds only the plugin for validation. Read failures
before changing anything: fix the skill when it is wrong, the case when it tests something no
claim says. Never delete a failing case to pass.

## Eval history

Gate `details` are shown to the person approving but no op reads them back, so each builder also
keeps its final runs in its page's own history file, `<history>/<page name>.jsonl` (the
orchestrator keeps the `<history>` folder next to the run folders, e.g.
`<runs>/<spaceId>/eval-history/`, so it outlives the run; one file per page, so parallel builders
never write the same file). Append one line per final run with a single shell append
(`printf '%s\n' '<json>' >> <file>`), never by rewriting the file:

```text
{"page": "Cache prompts", "revision": 7, "runId": "rw-20261211-cache-prompts-r7-evals", "cases": {"uses-cache-control": "3/3", "should-trigger-cost": "1/1"}}
```

`"k/n"` is runs passed of runs made. **A case passes only when k = n** (3/3 for a behaviour case,
1/1 for a trigger case); 0 < k < n is flaky and counts as failed, here and in the gate.

A re-gate (a claim changed, or a fix round) compares with the file's last line: the cases that
passed there and fail now are the pass→fail cases, and the **regression rate** is their number ÷
the cases present in both runs that passed there. Both go into the `evals` details and the report.

## Gates

Record each with `wiki_recordGate {pageId, gate, result, runId, revision, details}` once the
page revision is final (editing the page after recording makes the gate stale). `runId`:
`rw-<YYYYMMDD>-<page name>-r<revision>-<gate>`. `details` (≤ 20,000 chars): what ran, pass counts, findings.

| Gate         | Who and how                                                                                                                                 | pass / pass_with_notes / fail                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `evals`      | skill-builder: `claude plugin eval` as above                                                                                                | every case k = n / same, with notes / any case below n (flaky counts) |
| `trigger`    | orchestrator: the `plugin-dev:skill-reviewer` agent on `<work>/plugin/skills/<name>/SKILL.md`, plus the trigger cases' results              | description fires when it should and not otherwise                    |
| `security`   | skill-builder: the checklist above, driven by the space's `risk` pages (prompt injection, secrets, permissions, exfiltration, supply chain) | no open issue / minor notes / an open risk                            |
| `validation` | orchestrator: the `plugin-dev:plugin-validator` agent on `<work>/plugin`                                                                    | no errors / warnings only / errors                                    |

If the plugin-dev agents are not available, review against the same checklists yourself and say
so in `details`.

## Orchestrator gates

The orchestrator runs the trigger and validation gates as each builder returns:

- **trigger:** the `plugin-dev:skill-reviewer` agent on `<work>/plugin/skills/<name>/SKILL.md`,
  with the builder's trigger-case results;
- **validation:** the `plugin-dev:plugin-validator` agent on `<work>/plugin`.

Record both with `wiki_recordGate` on the same revision as the builder's gates. A real problem
goes back to that builder (SendMessage); its fix is a new revision, so the builder re-runs and
re-records `evals` and `security`, and the orchestrator re-runs trigger and validation. After 2
fix rounds on one page, record the failing gate as `fail` with details and report it.
