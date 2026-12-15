---
name: create-github-app
description: Creates (registers) a new Factory GitHub App for a person through GitHub's manifest flow - checks gh is signed in, asks for a smee webhook channel, the App name, owner and env file, serves a local "Continue to GitHub" page, writes the private key and the GITHUB_* env lines (0600), verifies the App's permissions and events, and optionally creates a public scratch repo with main protected. Use when the person asks to create, register or set up a GitHub App for Factory or for a dev Factory, needs a smoke-test App or scratch repo, or types /agent-factory:create-github-app. Not for installing the App on repos (that is Factory's Setup page), not for starting Factory or the smee relay, and never run by a factory lead.
---

# Create a Factory GitHub App

You help a person register a GitHub App for their Factory: a dev Factory, a teammate's, or their
own. The person clicks once on GitHub; the plugin's script does the rest on this machine.

## Rules

- **A person runs this, never a lead.** Run `printenv AGENT_FACTORY_LEAD` first. If it prints `1`,
  this is a factory lead: create nothing. Block the card instead, as the lead skill says, with
  "needs a smoke repo/App: a person runs /agent-factory:create-github-app", and stop.
- **Never show a secret.** The private key, the webhook secret, the client secret and the
  manifest `code` never go in a reply, a command line or a log. Never `cat`, `grep` or Read the
  env file or the `.pem`; the script's `--verify` reads them for you. The script prints only the
  App's id, slug and URL.
- **The code never goes on a command line.** The script reads it from its own callback, or from
  stdin with `--code`.
- **Run the script outside the sandbox** if this session has one: it listens on `127.0.0.1` and
  calls `api.github.com`.
- Write literal values into every command: shell state does not carry over between Bash calls.

`SCRIPT` below is `${CLAUDE_PLUGIN_ROOT}/scripts/create-github-app.mjs`.

## Steps

1. **gh.** Run `gh auth status`. If it isn't signed in, ask the person to run `gh auth login`
   themselves and stop until they have. (The App itself is created in their browser, as whoever
   is signed in to github.com there; `gh` is for the scratch repo and for checking names.)
2. **Webhook relay.** Ask for their smee channel URL (`https://smee.io/<id>`). If they have none,
   tell them to open https://smee.io, click "Start a new channel" and paste the URL. A public
   Factory URL that receives webhooks itself works too.
3. **Name, owner, files.** Ask, offering the defaults:
   - **App name**: e.g. `factory-dev-<their GitHub login>`. It must be unique on GitHub, at most 34
     characters.
   - **Owner**: their own account (default), or an organization they administer (`--owner <org>`).
   - **Factory public URL**: default `http://localhost:5184` (the dev web app). The App's setup and
     OAuth callback are `<public URL>/github/setup`.
   - **Env file**: default `<Factory checkout>/.env.factory`. Ask where their nrvo checkout is.
   - **Key file**: default `~/.factory/<app slug>.pem` (the folder is created 0700).

   **Never write App secrets into a git repo unless git ignores them.** For the env file, whatever
   path was chosen, and for a key file they chose: let `DIR` be the file's folder (its nearest
   existing parent if it doesn't exist yet). Run `git -C 'DIR' rev-parse --is-inside-work-tree`.
   If it prints `true`, the file is inside a work tree: run `git -C 'DIR' check-ignore -q 'FILE'`
   (the full path). Unless that exits 0, the file is **not** ignored: stop and ask for another
   path, or for them to add it to `.gitignore` first, then check again. Outside a work tree,
   nothing more to check.

   An existing env file keeps its other lines; only its `GITHUB_APP_ID`, `GITHUB_APP_SLUG`,
   `GITHUB_APP_PRIVATE_KEY_PATH`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_CLIENT_ID` and
   `GITHUB_APP_CLIENT_SECRET` lines are replaced (other `GITHUB_*` lines stay). Say so before
   running when the file already exists.
4. **Create.** Run, in the background (it waits for the person's click, up to 15 minutes):

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/create-github-app.mjs" --name '<name>' --webhook-url '<smee URL>' --env '<env file>' [--owner '<org>'] [--public-url '<url>'] [--key-file '<path>']
   ```

   Put each of the person's values in **single quotes**, as shown, so the shell expands no `$`,
   backticks or `!` in them. A value can't contain a single quote: if one does, ask for another
   value. Quote the same way in every command below.

   Its first line on stderr is `Open http://127.0.0.1:8799/ …`. Tell the person exactly:
   1. Open `http://127.0.0.1:8799/` in a browser on this machine, signed in to GitHub as the
      account (or an admin of the organization) that should own the App.
   2. Click **Continue to GitHub**.
   3. On GitHub, check the name and click **Create GitHub App**. Don't change the permissions or
      events.
   4. The browser comes back to a page saying the App was created; close it.

   Then wait for the script to finish. Exit 0 prints `{"id":…,"slug":"…","html_url":"…"}` on
   stdout: show it. Exit 1 says why (timed out, GitHub refused the code, port in use: pass
   `--port <n>` and use that port in the URL); nothing secret is in it. Exit 2 is a wrong
   argument.

   **Browser on another machine.** Have them forward the port, `ssh -L 8799:127.0.0.1:8799 <this
   machine>`, and open the same URL there. If that's not possible: when GitHub redirects to
   `127.0.0.1:8799/callback?code=…` and the page fails to load, they copy that whole URL, stop the
   background script, and run this themselves in a terminal on this machine, pasting the URL and pressing
   Enter when it asks (the code must not pass through this chat or a command line):

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/create-github-app.mjs" --code --env '<env file>' [--key-file '<path>']
   ```

   Codes work once and expire after an hour.
5. **Verify.**

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/create-github-app.mjs" --verify --env '<env file>'
   ```

   It prints one line per permission and event, `ok`, `MISSING` or `TOO LOW`, and
   `<slug> (<id>): pass` or `fail (n missing)`. Show the table. On a fail, send them to the App's
   settings page (`<html_url>` → App settings → Permissions & events) to fix it, then run it again.
6. **Scratch repo (optional).** Ask whether they want one for smoke tests. If yes, ask its name
   (default `factory-smoke`), and tell them it will be **public**: on a free personal plan,
   rulesets only work on public repos. Only with their yes:

   ```bash
   gh repo create <owner>/<repo> --public --add-readme --description "Factory smoke tests"
   ```

   Then protect `main` with a ruleset (Factory reads rulesets only; classic branch protection
   doesn't count): one approving review, approval of the most recent push, stale approvals
   dismissed, no force-push, no deletion, and only repo admins may bypass, through a pull request.
   Write this JSON to a file in a scratch folder with the Write tool:

   ```json
   {
     "name": "default-branch",
     "target": "branch",
     "enforcement": "active",
     "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
     "rules": [
       { "type": "deletion" },
       { "type": "non_fast_forward" },
       {
         "type": "pull_request",
         "parameters": {
           "required_approving_review_count": 1,
           "dismiss_stale_reviews_on_push": true,
           "require_code_owner_review": false,
           "require_last_push_approval": true,
           "required_review_thread_resolution": false
         }
       }
     ],
     "bypass_actors": [
       { "actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "pull_request" }
     ]
   }
   ```

   and run `gh api -X POST repos/<owner>/<repo>/rulesets --input <file>`. Check it with
   `gh api repos/<owner>/<repo>/rules/branches/main --jq '.[] | select(.type == "pull_request") | .parameters'`
   (expect `required_approving_review_count` 1 and `require_last_push_approval` true). Delete
   the JSON file afterwards.
7. **Next steps.** Tell them, briefly:
   - Start the dev Factory with this env file, as Factory's own docs say (nrvo
     `workers/factory/README.md`, "Register a GitHub App"), and the relay:
     `npx smee-client --url <smee URL> --target http://localhost:8791/hooks/github`.
   - Install the App from Factory's **Setup** page (Setup → Install the GitHub App → pick the
     scratch repo), signed in to Factory. Installing from GitHub directly would leave the install
     unclaimed by their Factory team.
   - To start over, delete the App on GitHub (`<html_url>` → Advanced) and run this skill again.
