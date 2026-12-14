# Factory: connect a GitHub App installation that already exists

Date: 2026-12-14. Size: a small change (short design). Branch: `factory-connect-existing-installation`,
off `nrvo-on-open-compute` (PR 641).

## Intent

A team admin whose GitHub account or organization already has Factory's GitHub App installed can
connect that installation to their team from Setup, in one try, without uninstalling. Today only a
fresh install can be claimed: when the App is already installed, GitHub's install link opens the
installation's settings and never sends the person back to `/github/setup` (found with a real App
on 2026-12-14; the README and Setup screen currently say to uninstall and reinstall).

## Goals, non-goals, anti-goals

- Goal: Setup offers **Connect an existing installation**; it claims an existing installation the
  signed-in person administers, with the same checks and outcome as a fresh install's claim.
- Non-goal: changing the fresh-install path, or how deliveries wait for a claim.
- Anti-goal: one team learning which other accounts installed the App. Factory serves many teams,
  so nothing lists installations to a person before GitHub has said which accounts they administer.
- Anti-goal: storing the person's GitHub user token, even between two steps.

## Approaches

1. **Sign in on GitHub, then find the person's installations (picked).** The button sends the
   person to GitHub's own sign-in for the App (`https://github.com/login/oauth/authorize`, the App's
   client id, Factory's one-time `state`). GitHub returns to the App's callback URL, `/github/setup`,
   with a code and no installation id. Factory exchanges the code, asks GitHub for this App's
   installations the person can reach (`GET /user/installations` with their token), keeps the ones
   they administer that no team has claimed, and claims when there is exactly one. With several,
   Setup shows one button per account; each repeats the sign-in with that account named in the
   state (an instant bounce once the person has authorized the App) and claims just that one.
2. **Type the account name first**, then sign in and claim it. One round trip, but the person types
   a login, and a typo is a dead end. Dropped: approach 1 needs no typing and covers the same case.
3. **List the App's unclaimed installations on Setup.** Dropped: it tells any team admin which
   accounts installed the App (the anti-goal).

## Design (approach 1)

- **Op** `installations.connect` (web, `manage` on the team, like `installations.start`): input
  `{ teamId, accountLogin? }`. Stores an install state as `installations.start` does (single use,
  15 minutes, the team and the person), plus the optional account login, and returns
  `{ connectUrl }`: GitHub's authorize URL with the App's client id and the state. Answers
  `unavailable` when the App has no client id configured.
- **`/github/setup`**, when the request has `code` and `state` but no `installation_id`: take the
  state (it must be a connect state), check the signed-in person is its owner (as today), exchange
  the code, list `GET /user/installations`, keep those of this App whose account the person
  administers (`userAdministers`, as today) and that no team has claimed (another team's: skipped;
  this team's: skipped, already connected). Filter to the state's account login when it has one.
  - exactly one: claim it through the existing claim steps (account half, wake waiting
    deliveries, `installations.importRepos`), then `/setup?installed=<id>`;
  - several: `/setup?choose=<login>,<login>` (account logins only, the person's own);
  - none: `/setup?error=none_to_connect`.
    The existing fresh-install branch (with `installation_id`) is unchanged.
- **GitHub client**: `listUserInstallations(userToken)` (paged like the repo list).
- **Setup screen**: the Connect button under Install; with `?choose=`, one "Connect <login>" button
  per login (each calls `installations.connect` with that login); a message for
  `none_to_connect`. The README's reinstall advice and the Setup hint become "use Connect an existing
  installation".
- **Schema**: the install state gains a nullable account login (account object; regenerate its
  migrations).
- Tests (Workers pool, fake GitHub): one, several, none, another team's, filtered by login, wrong
  signed-in person, expired state, and a GitHub failure going to `error=github`.

## Left to the builder

Naming inside the code, how the state marks a connect versus an install round trip, and the exact
Setup wording.
