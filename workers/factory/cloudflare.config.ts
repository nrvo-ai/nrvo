// Factory's Worker: the router (default export), the account object, one object per team and
// the GitHub Workflows. Settings come from the environment at build time (text bindings) or are
// set as secrets at deploy (README.md lists them). A text binding is read from the build's
// environment variable of the same name, except NODE_ENV: FACTORY_NODE_ENV, else `production` for
// `--mode production` and `development` otherwise (`cf dev`). The build's own NODE_ENV is left
// alone: it would also switch the web app to React's development build.
import { bindings, defineConfig, exports } from 'cf/config';

// Read without Node's global types: this file is also loaded for Worker type inference.
const hostEnv = (Reflect.get(Reflect.get(globalThis, 'process') ?? {}, 'env') ?? {}) as Record<
  string,
  string | undefined
>;
const text = (name: string, fallback = '') => bindings.text(hostEnv[name] ?? fallback);

export default defineConfig(({ mode }) => ({
  worker: {
    name: 'factory',
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-09-08',
    compatibilityFlags: ['nodejs_compat'],
    // open-compute serves the Worker on its own host name and refuses a workers.dev subdomain.
    workersDev: false,
    // Every request reaches the Worker first (sign-in, OAuth, MCP, RPC, GitHub's routes); the
    // rest falls through to the built web app, whose unknown paths answer index.html.
    assets: { notFoundHandling: 'single-page-application', runWorkerFirst: true },
    exports: {
      // Not under `cf dev`: the Vite plugin (2.0.0-rc.8) writes each declared export into its dev
      // entry as `export const <name>`, and `export const default` does not parse.
      ...(mode === 'production' ? { default: exports.worker() } : {}),
      AccountObject: exports.durableObject({ storage: 'sqlite' }),
      TeamObject: exports.durableObject({ storage: 'sqlite' }),
      GitHubEventFlow: exports.workflow({ name: 'factory-github-event' }),
      PrCheckFlow: exports.workflow({ name: 'factory-pr-check' }),
    },
    env: {
      ASSETS: bindings.assets(),
      ACCOUNT: bindings.durableObject({ worker: 'factory', exportName: 'AccountObject' }),
      TEAM: bindings.durableObject({ worker: 'factory', exportName: 'TeamObject' }),
      GITHUB_EVENT_FLOW: bindings.workflow({
        name: 'factory-github-event',
        worker: 'factory',
        exportName: 'GitHubEventFlow',
      }),
      PR_CHECK_FLOW: bindings.workflow({
        name: 'factory-pr-check',
        worker: 'factory',
        exportName: 'PrCheckFlow',
      }),
      NODE_ENV: bindings.text(
        hostEnv.FACTORY_NODE_ENV || (mode === 'production' ? 'production' : 'development'),
      ),
      FACTORY_PUBLIC_URL: text('FACTORY_PUBLIC_URL'),
      DEV_LOGIN: text('DEV_LOGIN', '0'),
      SUPERADMIN_EMAILS: text('SUPERADMIN_EMAILS'),
      FACTORY_REQUIRE_APPROVAL: text('FACTORY_REQUIRE_APPROVAL'),
      GOOGLE_CLIENT_ID: text('GOOGLE_CLIENT_ID'),
      GITHUB_APP_ID: text('GITHUB_APP_ID'),
      GITHUB_APP_SLUG: text('GITHUB_APP_SLUG'),
      FACTORY_GITHUB_ACCOUNTS: text('FACTORY_GITHUB_ACCOUNTS'),
      FACTORY_GITHUB_USERS: text('FACTORY_GITHUB_USERS'),
      GITHUB_APP_CLIENT_ID: text('GITHUB_APP_CLIENT_ID'),
      GITHUB_API_URL: text('GITHUB_API_URL', 'https://api.github.com'),
      POSTHOG_HOST: text('POSTHOG_HOST', 'https://us.i.posthog.com'),
      // Secrets are not declared here: a declared secret is required at every deploy, and
      // open-compute refuses an empty one. Each is optional (src/env.ts) and set only when its
      // feature is wanted: GOOGLE_CLIENT_SECRET, POSTHOG_KEY, GITHUB_APP_PRIVATE_KEY,
      // GITHUB_WEBHOOK_SECRET, GITHUB_APP_CLIENT_SECRET (README.md, Secrets).
    },
  },
}));
