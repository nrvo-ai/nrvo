// Study's Worker: the router (default export), the account object and one object per space.
// Settings come from the environment at build time (text bindings) or are set as secrets at
// deploy (README.md lists them). A text binding is read from the build's environment variable of
// the same name, except NODE_ENV: STUDY_NODE_ENV, else `production` for `--mode production` and
// `development` otherwise (`cf dev`). The build's own NODE_ENV is left alone: it would also switch
// the web app to React's development build.
import { bindings, defineConfig, exports } from 'cf/config';

// Read without Node's global types: this file is also loaded for Worker type inference.
const hostEnv = (Reflect.get(Reflect.get(globalThis, 'process') ?? {}, 'env') ?? {}) as Record<
  string,
  string | undefined
>;
const text = (name: string, fallback = '') => bindings.text(hostEnv[name] ?? fallback);

export default defineConfig(({ mode }) => ({
  worker: {
    name: 'study',
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-09-08',
    compatibilityFlags: ['nodejs_compat'],
    // open-compute serves the Worker on its own host name and refuses a workers.dev subdomain.
    workersDev: false,
    // Every request reaches the Worker first (sign-in, OAuth, MCP, RPC); the rest falls through
    // to the built web app (apps/study/web), whose unknown paths answer index.html.
    assets: { notFoundHandling: 'single-page-application', runWorkerFirst: true },
    exports: {
      // Not under `cf dev`: the Vite plugin (2.0.0-rc.8) writes each declared export into its dev
      // entry as `export const <name>`, and `export const default` does not parse.
      ...(mode === 'production' ? { default: exports.worker() } : {}),
      AccountObject: exports.durableObject({ storage: 'sqlite' }),
      SpaceObject: exports.durableObject({ storage: 'sqlite' }),
      DocFetchFlow: exports.workflow({ name: 'study-doc-fetch' }),
      FeedPollFlow: exports.workflow({ name: 'study-feed-poll' }),
      // Every 15 minutes: polls the feeds that are due in every space.
      FeedSweepFlow: exports.workflow({ name: 'study-feed-sweep', schedules: '*/15 * * * *' }),
    },
    env: {
      ASSETS: bindings.assets(),
      ACCOUNT: bindings.durableObject({ worker: 'study', exportName: 'AccountObject' }),
      SPACE: bindings.durableObject({ worker: 'study', exportName: 'SpaceObject' }),
      DOCUMENTS: bindings.r2({ name: 'study-documents' }),
      DOC_FETCH_FLOW: bindings.workflow({
        name: 'study-doc-fetch',
        worker: 'study',
        exportName: 'DocFetchFlow',
      }),
      FEED_POLL_FLOW: bindings.workflow({
        name: 'study-feed-poll',
        worker: 'study',
        exportName: 'FeedPollFlow',
      }),
      FEED_SWEEP_FLOW: bindings.workflow({
        name: 'study-feed-sweep',
        worker: 'study',
        exportName: 'FeedSweepFlow',
      }),
      // services/fetch (services/fetch/README.md); its secret FETCH_SECRET is set at deploy.
      FETCH_URL: text('FETCH_URL', 'http://127.0.0.1:8790'),
      NODE_ENV: bindings.text(
        hostEnv.STUDY_NODE_ENV || (mode === 'production' ? 'production' : 'development'),
      ),
      STUDY_PUBLIC_URL: text('STUDY_PUBLIC_URL'),
      DEV_LOGIN: text('DEV_LOGIN', '0'),
      SUPERADMIN_EMAILS: text('SUPERADMIN_EMAILS'),
      STUDY_REQUIRE_APPROVAL: text('STUDY_REQUIRE_APPROVAL'),
      GOOGLE_CLIENT_ID: text('GOOGLE_CLIENT_ID'),
      POSTHOG_HOST: text('POSTHOG_HOST', 'https://us.i.posthog.com'),
      // Secrets are not declared here: a declared secret is required at every deploy, and
      // open-compute refuses an empty one. Each is optional (src/env.ts) and set only when its
      // feature is wanted: GOOGLE_CLIENT_SECRET, POSTHOG_KEY, FETCH_SECRET (README.md, Secrets).
    },
  },
}));
