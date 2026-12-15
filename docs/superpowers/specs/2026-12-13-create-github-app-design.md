# /agent-factory:create-github-app: short design

Date: 2026-12-13. A small change, stacked on `feat/plugin` (PR #1).

## Intent

Setting up a Factory's GitHub App, its webhook relay and a protected scratch repo took several
manual steps during the first real-GitHub smoke test. This change packages them so they can be
repeated, by people now and, later, by leads through a sandbox org.

**Who runs it (decided):**

- you, setting up a dev Factory again
- a new nrvo-ai teammate
- someone standing up their own Factory when it becomes a service
- leads, when a feature needs a test App or a smoke repo, for example probing Factory for security
  issues while turning it into a service

## Decisions

- **Option C (decided).** In this change, only a person runs the setup. A lead that needs it asks
  through its card. Letting leads create smoke repos themselves, in a separate sandbox GitHub org,
  is a follow-up issue linked to the containers issue (#4).
- **Shape (decided).** A skill plus a script in the agent-factory plugin. It is not a plugin
  workflow: the flow is one person's click and a local callback, so there is nothing to fan out to
  subagents.
- **Delivery (decided).** A stacked draft PR into `feat/plugin`. It is reviewed on its own and ships
  as part of PR #1 once merged into that branch.

## What gets built

- **`plugins/agent-factory/scripts/create-github-app.mjs`** (Node, no dependencies). The manifest
  flow used by hand on 2026-12-13, made permanent:
  - Arguments: `--name <app name>`, `--webhook-url <smee or public URL>`,
    `--public-url <Factory public URL>` (default `http://localhost:5184`),
    `--env-file <path>`, `--key-file <path>` (default `~/.factory/<slug>.pem`),
    `--owner <org>` (optional: create the App under an organization instead of the user), and
    `--port` (default 8799).
  - **Manifest.** Factory's permissions and events:
    - Permissions: contents write, pull_requests write, issues write, checks read, metadata read,
      members read.
    - Events: issues, issue_comment, pull_request, pull_request_review,
      pull_request_review_comment, check_suite, push.
    - Callback and setup URL: `<public>/github/setup`, with `request_oauth_on_install: true`.
    - `public: false`.
  - **Flow.**
    1. Serve a "Continue to GitHub" page on `127.0.0.1:<port>` that posts the manifest. The target
       is `/settings/apps/new`, or `/organizations/<org>/settings/apps/new` with `--owner`.
    2. Check a random `state` on the callback.
    3. Exchange the code with `gh api -X POST /app-manifests/<code>/conversions`.
    4. Write the key and the env lines `GITHUB_APP_ID`, `GITHUB_APP_SLUG`,
       `GITHUB_APP_PRIVATE_KEY_PATH`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_CLIENT_ID` and
       `GITHUB_APP_CLIENT_SECRET`. Both files are mode 0600. An existing env file keeps its other
       lines, and its old `GITHUB_*` lines are replaced.
    5. Print only `{ id, slug, html_url }` and exit.
  - **Manual fallback.** `--code <code>`, or a pasted callback URL, finishes the exchange without
    the server. This covers a browser on another machine.
  - **Never** print or log a secret. Never put a secret on argv.
- **`plugins/agent-factory/skills/create-github-app/SKILL.md`**, the person-run skill:
  1. Check `gh` is signed in.
  2. Ask for a smee channel, or tell the person to create one at https://smee.io.
  3. Ask the App name and owner, and where the env file goes. Default: the Factory checkout's
     `.env.factory`, checked to be gitignored.
  4. Run the script and tell the person exactly what to click.
  5. Verify the App's permissions and events by signing a JWT with the new key (a small check in the
     script: `--verify`).
  6. Optionally create a scratch repo with `gh`:
     - It has a README.
     - It is public on a free personal plan, because branch protection needs it there.
     - Protect `main`: one approving review, no force-push, no deletion.
  7. Print the next steps: start the dev Factory with the smee relay, then install the App from
     Factory's Setup page.
- **Lead skill.** One rule: when a feature needs a test GitHub App or a smoke repo, the lead blocks
  its card with "needs a smoke repo/App: a person runs /agent-factory:create-github-app", and never
  tries to create one itself.
- **Docs.** README: a "Set up a Factory GitHub App" section pointing at the skill.
  `docs/smoke-test.md`: Part 2 setup uses the skill.
- **Follow-up issue** (filed by the controller, not the builder): "Sandbox org where leads can create
  smoke repos (option B)", linking #4.

## Non-goals

- Leads creating repos or Apps themselves.
- Starting the dev Factory or the smee relay. Factory's own docs cover that.
- Installing the App: that's Factory's Setup page, bound to the signed-in Factory user.

## Left to the builder

- How the server stops if nobody clicks (a timeout, e.g. 15 min, then exit 1 with no files written).
- How the JWT check is shared with the rest of the plugin.
- The exact wording of the skill.
