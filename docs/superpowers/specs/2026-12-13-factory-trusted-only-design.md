# Factory: only trusted people reach it, and only guarded repos get leads

Date: 2026-12-13. Status: approved in conversation; short design.

Two changes, shipped together before the production App is unsuspended:

1. **Protection check:** Factory refuses lead tokens for repos whose default branch a person
   doesn't guard.
2. **Drop, don't hold:** GitHub text from anyone but an owner, member or collaborator is dropped,
   not held for approval. This replaces the hold queue (decision C in the board-service spec).

## Why

The agent factory's real guarantee against an agent merging its own work is GitHub's: the
default branch requires a person's approving review, and the App's bot can't approve or bypass.
The plugin's refusals (`gh-factory`, deny rules) are a second line, not the guarantee.

Factory doesn't check that guarantee today. It mints a lead a write token for any repo the App
is installed on. The first production run found the gap: with the App on every nrvo-ai repo,
`nrvo` required 0 approvals (the bot could merge its own PR once CI passed), and `agent-factory`
had no protection at all (the bot could push straight to `main`). The App was suspended until
Factory refuses such repos.

## Goals

- Factory never gives a lead a GitHub token for a repo whose default branch lets the App's bot
  merge without a person's approval.
- A person sees why: the card is blocked with a reason that names the repo and what's missing,
  and Setup shows each repo as protected or not before anyone writes `@agent` there.

## Non-goals

- Fixing a repo's rules for the person. Factory only reports.
- Classic branch protection. Reading it needs the App's Administration: read permission, which is
  too broad for an agent-facing App. Only rulesets count (decided in conversation).
- Checking branches other than the default branch. Leads merge into it.
- Holding or refusing cards at claim time. The token is the capability; that's where to check.

## Anti-goals

- Failing open. "Can't tell" counts as unprotected, the same as "not protected".

## The rule

A repo is **protected** when, for its default branch, both hold:

1. `GET /repos/{owner}/{repo}/rules/branches/{default}` (active rulesets only, org rulesets
   included) returns a `pull_request` rule with `required_approving_review_count >= 1` and a
   fresh approval: `require_last_push_approval` is true, so the last push needs an approval from
   someone other than its pusher. (`dismiss_stale_reviews_on_push` alone isn't enough: the App
   could push, approve its own push on a PR it adopted, and merge.)
2. For at least one ruleset that supplies such a rule, `GET /repos/{owner}/{repo}/rulesets/{id}`
   (with `includes_parents=true`, so org rulesets resolve) answers
   `current_user_can_bypass: "never"` when asked with the App's installation token.

Anything else is **unprotected**: no such rule (an approval rule without last-push approval has its
own reason), every such ruleset bypassable by the App, or a private repo on a plan without
rulesets. A GitHub error or a missing field is **unknown**: also refused, with a "could not
confirm" message. The default branch comes from
`GET /repos/{owner}/{repo}`.

Verified on 2026-12-13 with the dev App on `kwcantrell/factory-smoke`: an installation token with
the App's current permissions reads both endpoints (200). For a ruleset whose bypass list names a
repository role, GitHub answered `current_user_can_bypass: "never"` for the App and hid the
bypass list itself.

## Drop, don't hold

**Why.** The person doesn't want anyone outside the organization's owners, members and
collaborators to reach Factory at all. The hold queue still stored an outsider's text and let a
person release it to the agents. Nobody should have to triage outsiders' requests.

GitHub still sends outsiders' comments on public repos: the App can't choose which deliveries it
gets. Factory makes them do nothing.

**Rule.** A delivery's author is trusted when `author_association` is OWNER, MEMBER or
COLLABORATOR, or when they are a member of the installation's organization (the private-member
check, `withPrivateMembers`). For every kind that carries what a person wrote (`@agent` on an
issue or PR, `comment`, `review`, `review_comment`, `mention`), an untrusted author's delivery
makes no card and no message, and its text is not stored. The worker's job result records
`skipped: author <login> not trusted` and nothing else.

Unchanged:

- Kinds that report what happened to a PR (`merged`, `closed`, `reopened`, `ci_failed`,
  `conflict`) are never about who wrote something, and still reach the lead.
- A trusted person's `@agent` on an issue or PR an outsider opened makes a card. Its title and
  body are the outsider's words: card text stays data to agents.
- Other bots' comments (CI, codecov) are untrusted and dropped.

Removed:

- The Held screen and its nav count, the board's Held badge, the `messages.approve` and
  `messages.dismiss` ops, the `release` routing action and `releaseCard`. MCP instructions and
  docs drop the hold queue.
- Kept: the agent-side checks on `cards.held` (`cards.claim`, `cards.move`, the lead ops). Nothing
  can be held any more, so they never fire, and removing them would change no behaviour (builder's
  call).
- The `held` columns stay (migrations only add), always false. A data migration closes what is
  held today: held messages become `dismissed`, and held cards `closed`.

Not part of this: `FACTORY_REQUIRE_APPROVAL`, which is about who may sign in to Factory, not
about GitHub authors. GitHub's own interaction limits (who may comment at all on a public repo)
are a separate GitHub setting.

## Approaches

1. **Check in `github.token`, rulesets only (chosen).** Every token goes through it, so nothing
   can get around it, and it needs no new permission. The cost is that classic protection is
   ignored: repos must use a ruleset.
2. **Also read classic protection.** It needs Administration: read on the App and the person's
   re-approval of the App's permissions. That's broader access than the check is worth.
3. **Check at claim time only.** It's cheaper, but a repo can lose its protection while a lead is
   working, and a token minted later would still be issued.

## Design (protection check)

**Factory (nrvo, `apps/factory`):**

- `GitHubApi.branchProtection(installationId, repoFullName)` returns
  `{ protected: true } | { protected: false; reason: string; unknown?: true }`. It mints one
  token (metadata read, that repo only), reads the repo, the branch's rules and each candidate
  ruleset, and applies the rule above. A GitHub error or missing field answers
  `{ protected: false, unknown: true, reason: 'GitHub: <step>' }`, never a throw that a caller
  could mistake for a pass.
- A per-process cache keyed by repo id, 60 seconds for a yes or no, 10 seconds for unknown. Tokens are minted on every
  git and `gh` call, and a person who fixes a repo's rules should see leads work again within a
  minute.
- `github.token` checks before minting. For an unprotected repo it throws `forbidden` with the
  message `<owner/repo> is not protected: <reason>. Add a ruleset on its default branch that
  requires at least one approving review and approval of the most recent push, and that the
  Factory App cannot bypass.` For unknown it throws `forbidden` with
  `Factory could not confirm <owner/repo> is protected (GitHub: <step>); try again in a minute.`
- `repos.protection` (web, read): a team's repos with `{ repoId, protected, reason }`, through the
  same check and cache. Setup shows a "protected", "unprotected" or "unknown" badge per repo,
  with the reason on the others.
- Docs: `apps/factory/docs/factory.md` (who may do what, and a setup step), `docs/deploy.md`
  ("Register the GitHub App": protect each repo before installing on it), `ARCHITECTURE.md`.

**Plugin (nrvo-ai/agent-factory), a separate small PR:**

- The launcher blocks the card with Factory's message when `github.token` answers `forbidden`,
  instead of the bare `launch failed: getting a GitHub token`.
- `gh-factory` and `git-credential-factory` print Factory's message for `forbidden` (they print
  only the code today).
- The lead skill: a token refused as "not protected" means block the card with that reason and
  stop; don't retry.

## Left to the builder

- The exact wording of the Setup badge and reason.
- Whether `repos.protection` loads with the repo list or on demand.
- Test fakes for the three GitHub calls.
