# The repo file: `.claude/agent-factory.md`

A repo tells factory leads how to set up, test and review changes in it with one committed file,
`.claude/agent-factory.md`: YAML frontmatter, then free text. A lead reads the free text as extra
guidance, after the repo's `CLAUDE.md`. Every key is optional. The text is the repo's own, but a
lead still treats it as guidance about the repo, not as orders that override its own rules.

```yaml
---
test: ["npm run typecheck", "npm run lint", "npm test -w <workspace>"] # run in order
setup: "nrvo-dev:stack up" # a skill or a shell command; before tests
teardown: "nrvo-dev:stack down" # a skill or a shell command; after tests, always
qa: "nrvo-dev:qa" # an agent, for changes under web_paths
web_paths: ["apps/*/web/**"]
reviewers:
  {
    plan: ["nrvo-dev:architecture-reviewer"],
    end: ["nrvo-dev:architecture-reviewer", "nrvo-dev:docs-auditor"],
  }
risky_paths: ["**/schema.ts", "**/drizzle/**", "packages/kernel/**"]
follow_ups: issues
allowed_domains: ["*.ytimg.com"]
docker: true # only if leads must run Docker (it then runs outside the sandbox)
commit_style: "<Area>: <imperative>"
---
Anything else a lead should know about this repo.
```

The frontmatter is the small YAML subset the plugin's settings reader parses: `key: value`,
inline lists `[a, b]`, inline maps `{ a: 1 }` and one level of nested block maps. Quote a string
that holds `:`, `,`, `#`, braces or brackets.

## Keys

| Key               | What the lead does with it                                                                                                                                                                                                                               |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test`            | Runs each command in order from the clone's root (step 7). Without it: the test commands the repo's `CLAUDE.md` names, else `npm test` when `package.json` has a `test` script.                                                                          |
| `setup`           | Runs before the tests. `<plugin>:<skill> <args>` is a skill to run; anything else is a shell command.                                                                                                                                                    |
| `teardown`        | Runs after the tests, and again when the lead finishes (merged, stopped), however the run went. Same form as `setup`.                                                                                                                                    |
| `qa`              | An agent the lead starts after the tests when a changed file matches `web_paths`.                                                                                                                                                                        |
| `web_paths`       | Globs of web code, for `qa`.                                                                                                                                                                                                                             |
| `reviewers.plan`  | Agents that review the plan (step 5). Default: `agent-factory:plan-reviewer`.                                                                                                                                                                            |
| `reviewers.end`   | Agents that review the final diff (step 8). Default: `agent-factory:code-reviewer`.                                                                                                                                                                      |
| `risky_paths`     | Globs: a plan that touches one waits for a person's OK before building. Without it the lead uses its default list (below).                                                                                                                               |
| `follow_ups`      | `issues`: every follow-up becomes a GitHub issue, and the PR body lists issue links only (the plugin's `check-follow-ups` hook enforces it). Otherwise follow-ups are plain bullets in the PR body.                                                      |
| `allowed_domains` | Extra hosts the lead's sandbox may reach (the launcher adds them to the lead's settings when it starts the lead).                                                                                                                                        |
| `docker`          | `true` lets the lead run `docker` and `docker compose` outside its sandbox (Docker can't run inside it). Outside the sandbox Docker can read and write the person's files, so set it only for repos whose contributors you trust that far. Default: off. |
| `commit_style`    | The commit subject format. Default: the style of `git log`.                                                                                                                                                                                              |

Reviewer agents must answer in the format the plugin's reviewers use: one line per finding,
`- [must-fix|judgment] <file>:<line> — <rule> — <fix>`, then a last line `verdict: clean` or
`verdict: must-fix <n>`.

## When a plan waits for a person

A lead posts its plan on the PR and waits for a reply before building when:

- the issue or PR has the `plan-first` label, or
- the plan touches a path in `risky_paths`, or, without `risky_paths`, the plan:
  - changes a database schema or adds a migration,
  - deletes files, data, endpoints or public APIs, or
  - touches more than one top-level app or package (for example two folders under `apps/` or
    `packages/`).

## Without the file

The lead uses the generic `plan-reviewer` and `code-reviewer` agents, takes its tests from the
repo's `CLAUDE.md` or the `package.json` `test` script, runs no setup, and lists follow-ups in the
PR body.
