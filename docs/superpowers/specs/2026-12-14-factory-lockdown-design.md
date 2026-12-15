# Factory lockdown while testing — design

Date: 2026-12-14. Size: small change.

## Why

Factory is being tested by one person (kwcantrell) on the nrvo-ai organization before it opens to
others. Until then it should be locked down hard: installable only on nrvo-ai, and acting only on
GitHub activity from kwcantrell and from Factory's own App. The open review findings on PR #639
(outsider text kept in job rows, the residual approval gap, Setup's concurrency) are deferred to
when Factory opens up; this lock also covers the first of them for now, since outsider deliveries
are never stored.

## Goals, non-goals, anti-goals

- Goal: a delivery from any other installation account, or sent by anyone other than an allowed
  user, Factory's own App or (for CI results) a CI app, is dropped before it is queued and leaves
  nothing in the database.
- Goal: an installation on any other account can't be claimed.
- Goal: the lock can't fall off silently on a production redeploy.
- Non-goal: changing who can sign in to the Factory web app (new accounts already wait for a
  superadmin's approval).
- Non-goal: fixing the deferred review findings.
- Anti-goal: anything that relies only on who happens to be in the nrvo-ai organization; adding a
  collaborator must not let them in.

## Approaches

1. **Check at the door, in the webhook (picked).** Allowlists of installation accounts and sender
   logins are checked in `handleGitHubWebhook` before the job is inserted; the setup route refuses
   other accounts. Outsider text is never stored. ~40 lines plus tests.
2. Check in the worker (`runGitHubEvent`), next to the trusted-author gate. Fits the existing code
   slightly better, but every delivery is still queued in full and must be scrubbed afterwards: the
   storage gap the reviews found.
3. GitHub settings only (App installable only on nrvo-ai, no other members or collaborators). No
   code, but nothing in Factory enforces it; one invite opens it.

Picked 1: it is the only one where Factory itself refuses outsiders and keeps nothing from them.

## Design

**Settings** (`apps/factory/server/src/env.ts`, comma lists, case-insensitive):

- `FACTORY_GITHUB_ACCOUNTS`: installation account logins Factory accepts (here `nrvo-ai`).
- `FACTORY_GITHUB_USERS`: GitHub logins whose deliveries Factory accepts (here `kwcantrell`).
- `*` means "no restriction" (today's behaviour: any account; any trusted author).
- In production both are required: Factory refuses to start without them. In development, unset
  means `*`, so tests and fixtures keep today's behaviour. (My call: it makes opening up a
  deliberate config change.)

**Webhook** (`github/webhook.ts`): after the signature check and JSON parse, and before the
`webhook_deliveries` insert, the delivery is accepted only when both hold:

- `installation.account.login` is in `FACTORY_GITHUB_ACCOUNTS`. A delivery with no installation
  account is accepted only if the accounts list is `*`.
- `sender.login` is in `FACTORY_GITHUB_USERS`, or is Factory's own App (`${GITHUB_APP_SLUG}[bot]`),
  or the event is `check_suite`. A missing sender is dropped.

A dropped delivery answers `202 { ok: true, ignored: true }` (so GitHub doesn't retry) and writes
nothing: no delivery id, no job.

`check_suite` passes whatever its sender because CI results are sent by CI apps, carry only status
and the commit message, and only allowed users and the App can push to these repos. (My call.)

**Claim** (`github/setup.ts`): claiming an installation whose account isn't in
`FACTORY_GITHUB_ACCOUNTS` is refused with a new `account` error, shown on the setup page as
"Factory doesn't accept installations on this GitHub account." (not naming the allowed accounts).

**Unchanged:** the worker's trusted-author gate stays (defence in depth, and it is what applies once
the lists are `*`). The web app's sign-in approval stays.

**Tests** (ops level, real Postgres): an outside account's delivery, an outside sender's comment, a
missing sender and a missing installation are dropped with no job and no delivery row; an allowed
user's, the App's and a `check_suite` from another sender are queued; `*` accepts everything as
today; a claim on another account is refused; production config without the lists fails to start.

**Docs:** `apps/factory/docs/deploy.md` (the two settings, `*` to open up), `docs/factory.md`
(the lockdown, in the trust section), `apps/factory/CLAUDE.md` and `ARCHITECTURE.md` (one line
each), and `.env` examples.

**Where:** committed on PR #639's branch, so the App is unsuspended with the lock in place. (My
call.)

## Left to the builder

Exact error text, where the allowlist check lives (a small helper next to `verifySignature`), and
test file placement (`webhook.test.ts`, `installations.test.ts`).
