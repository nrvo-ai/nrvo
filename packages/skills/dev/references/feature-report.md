# Feature report

The report a `feature-lead` agent returns, and that the `task` skill collects from each lead and
summarises for the user. The same text, plus a Verification checklist, is the draft PR's body.

## Format

```
feature: <name>  branch: feat/<name>  pr: <url | none (why)>
stack: <apps> on fixture <key>   tests: <commands> → <pass|fail>
## Fixed
## Needs your call
## Disputed
```

- **Line 1.** `pr:` is the draft PR's URL, or `none (<why>)`: `none (no remote)`, `none (dry run)`,
  `none (gh: <first line of the error>)`, `none (must-fix open)`, `none (blocked: <step>)`.
- **Line 2.** `stack:` names the apps `stack up` started and the fixture key of each
  (`autologger, study on fixture 3f2a…/9c1e…`), or `none (<why>)`. `tests:` lists the commands that
  ran, then `pass` or `fail` (with the first failing command named when it fails).
- **`## Fixed`.** One line per review finding the lead fixed, plan review included:
  `- <file>:<line> — <rule> — <what changed> (<sha>)`. Then one line per task done:
  `- task <n>: <what it built> (<sha>)`.
- **`## Needs your call`.** Every `judgment` finding, kept as the reviewer wrote it; `must-fix`
  findings still open after the last fix round, marked `(open after <n> rounds)`; and anything the
  lead could not decide or finish (a failing test it could not fix, a qa failure, a step skipped
  and why).
- **`## Disputed`.** Each `must-fix` finding the lead did not fix because it disagrees: the finding
  line verbatim, then `  reason: <why, with the file, rule or code that shows it>`.

Every section heading appears even when empty; an empty section holds the single line `None.`
Nothing else goes in the report: no narrative of the work, no file dumps.

## As the PR body

The draft PR's body is the report, then these two sections, then the attribution line:

```markdown
## Verification

- [x] <command> at <sha> — pass
- [ ] <command> at <sha> — fail: <first error line>
- [x] plan review (architecture-reviewer) at <sha>
- [x] end review (architecture-reviewer, docs-auditor) at <sha>
- [x] qa smoke on the worktree stack
- [ ] <what a person should still check by hand>

## Follow-ups

None
```

One checkbox per line, ticked only for what ran and passed; each test line names the commit it ran
at (the last fix round's HEAD when fixes followed the first run). Follow-ups lists only issues already
filed (`- #<n> <title>`; the plugin's hook blocks a bullet with no issue number), otherwise `None`.
End the body with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.

## Branch and commit conventions

Branch `feat/<feature>`. Commit subjects are `<Area>: <what changed, imperative, under ~70
chars>`, areas as in `git log` (`AutoLogger`, `Study`, `Core`, `Host`, `Web`, `Media`, `MCP`,
`Companion`, `stt`, `Plugins`, `nrvo-dev`, `Docs`, `Dev`), followed by a body for the why. The
`task` skill puts these in each lead's brief.
