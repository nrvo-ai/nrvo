# Feature report

The report a factory lead writes when it publishes (step 9 of `/agent-factory:lead`). It replaces
the draft PR's body, followed by a Verification checklist and Follow-ups.

## Format

```
feature: <name>  branch: <branch>  pr: <url>
setup: <what ran | none (<why>)>   tests: <commands> → <pass|fail>
## Fixed
## Needs your call
## Disputed
```

- **Line 1.** `pr:` is the draft PR's URL.
- **Line 2.** `setup:` names the repo file's `setup` that ran (`setup: npm run db:up`), or
  `none (<why>)`: `none (no setup in the repo file)`, `none (no repo file)`. `tests:` lists the
  commands that ran, then `pass` or `fail` (with the first failing command named when it fails).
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

The PR body is the report, then these two sections, then the attribution line:

```markdown
## Verification

- [x] <command> at <sha> — pass
- [ ] <command> at <sha> — fail: <first error line>
- [x] plan review (<reviewer>) at <sha>
- [x] end review (<reviewers>) at <sha>
- [x] qa (<agent>) on <what it checked>
- [ ] <what a person should still check by hand>

## Follow-ups

None
```

One checkbox per line, ticked only for what ran and passed; each test line names the commit it ran
at (the last fix round's HEAD when fixes followed the first run).

Follow-ups: when the repo file sets `follow_ups: issues`, list only issues already filed
(`- #<n> <title>`; the plugin's hook blocks a bullet with no issue number), otherwise `None`.
Without that setting, list each follow-up as a plain bullet, or `None`.

End the body with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.

## Branch and commit conventions

The branch is the one in the lead's state file (`feat/<feature>`, or the adopted PR's branch).
Commit subjects follow the repo file's `commit_style` when it has one, otherwise the style of
`git log` on the default branch, with a body that says why.
