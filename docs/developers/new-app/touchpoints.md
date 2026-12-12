# Touchpoints: where the repo names an app

Every place outside `apps/<name>/` that has to know about an app. Add the new app next to the
existing apps' entries, then sweep with `git grep` (below): this list is a start, not a proof. Add
whatever the sweep finds to this file.

## Build and workspace

- `package.json` `workspaces`: `"apps/<name>/*"` (an app's folders are workspaces; Study's are
  `apps/study/*`). Root scripts (`dev:server`, `db:migrate`…) name workspaces by package name.
- `package-lock.json`: regenerate with `npm install` at the root; never edit by hand.
- `biome.json`: the app's `overrides` block (`includes: ["apps/<name>/**"]`, `noRestrictedImports`
  forbidding other apps' packages and paths), and every package's block that forbids importing apps
  (the path group `**/apps/**` and package names such as `@autologger/server`,
  `@autologger/web`, `@autologger/contract`, `@nrvo/study-server`, `@nrvo/factory-server`).
- `tsconfig.base.json` / project references, if any name app paths.
- Packages that read an app's files: `packages/documents/test/db.ts` and
  `packages/knowledge/test/db.ts` apply AutoLogger's migrations (`apps/autologger/server/drizzle`)
  through a relative `new URL('../../../apps/…')`. Lint does not catch these (not an import).

## Run and ship

- Dev: `compose.<name>.yaml` at the root (own project name, ports, volumes) or the app's
  services in `compose.dev.yaml` (`working_dir`, bind mounts, build targets).
- Deploy (when the app ships; Factory's public deployment is out of scope, so it has none):
  `apps/<name>/compose.yaml` (run from the repo root with `-f apps/<name>/compose.yaml`,
  so its build context is `../..`) and `apps/<name>/Dockerfile`, like AutoLogger's.
- `Dockerfile`: `COPY <app>/package.json` lines in the deps stage (every workspace!), the web build
  stage, `WEB_DIST`, `WORKDIR`, files the server reads at runtime (e.g. the import helper). Also
  check every **package** the server imports is copied (an image once lacked
  `packages/host` until the move); build the `runtime` target and start it (`/healthz`). A dev-only
  app adds a stage and target to `apps/autologger/Dockerfile` instead (Factory's `factory-web` and
  `factory`: `docker build --target factory -f apps/autologger/Dockerfile .`) and its two
  `package.json` lines in the deps stage.
- `.github/workflows/*.yml`: build/test steps (by workspace name), path filters, and the
  `plugins.yml` hook tests that create fake `apps/…/drizzle` trees. A new web app gets a build
  step in `ci.yml` (Study's and Factory's share `packages/ui`); `npm test` already covers every
  workspace.
- `.gitignore`: the app's local data folders (`apps/<name>/server/data/`).
- `.claude/settings.json` permission rules for the app's compose file and workspace commands
  (`docker compose -f compose.<name>.yaml`, `npm test -w @nrvo/<name>-server`…).
- `.env.example` / `.env.<name>`: documented variables; the server's `env.ts` defaults.

## Agents and docs

- Root `README.md` (apps table, the repository table, the test-database note), `ARCHITECTURE.md`
  (layout, the list of non-op routes, the per-app migration sets), `CLAUDE.md` (app list, the
  non-op routes, the authorization wrappers). A new non-op route is listed in all three places. The app's own `README.md`, `ARCHITECTURE.md` and `docs/` stay in `apps/<name>/`.
- `docs/developers/contributing.md` (where to generate migrations, the commit areas) and
  `docs/developers/recipes/schema-change.md` (which apps a kernel or module schema change
  regenerates: every app whose `drizzle.config.ts` lists it).
- `docs/developers/*.md` (platform docs; AutoLogger's `/docs` site publishes files with front
  matter from both `apps/autologger/docs/` and `docs/`),
  `docs/developers/platform-modules.md` (module map), user guides that name paths
  (`apps/autologger/docs/ui-inventory.md` is unpublished history: leave its paths alone).
- Every `packages/*/CLAUDE.md` that names the app's files as the host implementation.
  They also quote test paths from the app's folder (`vi.mock('../../../../../packages/…')` from
  `apps/<name>/server/src/test`): one folder deeper is one more `../`. The `docs-auditor` agent finds
  the rest.
- Plugins: `plugins/*/skills/**` and `plugins/*/agents/*` that name app paths;
  `plugins/nrvo-dev/scripts/guard-edits.mjs` (protects every `drizzle/` output folder, and
  **finds the repo root by an app's schema file**, `apps/autologger/server/src/db/schema.ts`: move
  it and the guard silently stops guarding) and the `plugins.yml` test trees, `.mcp.json` `--cwd`
  paths, `.claude-plugin/marketplace.json` descriptions; bump the plugin version
  (`plugins/CLAUDE.md`).
- `.claude/settings.json` permission rules that name paths.
- Links to the repo tree in the web app (`links.ts`, landing page) and in docs (`/tree/main/apps/…`):
  they point at GitHub's `main`, so they are broken until the change merges.
- Code comments in packages and `apps/stt` that name the app's files as the example host.
- Markdown tables: Biome formats `.md`, so a longer path in a table fails `biome check` until
  `npx biome format --write <files>` realigns it.

## The sweep

```bash
# everywhere a sibling app is named is a candidate place for the new one
git grep -n -i "apps/study\|study-server\|study-web" -- . ':!apps/study' ':!package-lock.json'
```

Each hit is either extended for the new app or explained in the PR. Then check the new app's own
references: `node plugins/nrvo-dev/scripts/check-refs.mjs` finds paths, links, skill names and
workspace names that don't exist. A relative Markdown link in a README or CLAUDE.md one folder
deeper needs one more `../`. Read what you wrote in prose, not only the paths.
