// The market Worker: the router (default export), the account object and one desk object per
// team. Settings come from the environment at build time (text bindings) or are set as secrets at
// deploy (README.md lists them). A text binding is read from the build's environment variable of
// the same name, except NODE_ENV: MARKETS_NODE_ENV, else `production` for `--mode production` and
// `development` otherwise (`cf dev`). There is no web app in this project, so no assets: every
// path the host does not serve answers 404.
import { bindings, defineConfig, exports } from 'cf/config';

// Read without Node's global types: this file is also loaded for Worker type inference.
const hostEnv = (Reflect.get(Reflect.get(globalThis, 'process') ?? {}, 'env') ?? {}) as Record<
  string,
  string | undefined
>;
const text = (name: string, fallback = '') => bindings.text(hostEnv[name] ?? fallback);

export default defineConfig(({ mode }) => ({
  worker: {
    name: 'markets',
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-09-08',
    compatibilityFlags: ['nodejs_compat'],
    // open-compute serves the Worker on its own host name and refuses a workers.dev subdomain.
    workersDev: false,
    // No cron trigger: open-compute gives a Worker with one a second deployment
    // (workers/study/README.md), and nobody has confirmed they fire there. The nightly run is each
    // desk object's own alarm (src/objects/desk.ts).
    exports: {
      // Not under `cf dev`: the Vite plugin (2.0.0-rc.8) writes each declared export into its dev
      // entry as `export const <name>`, and `export const default` does not parse.
      ...(mode === 'production' ? { default: exports.worker() } : {}),
      AccountObject: exports.durableObject({ storage: 'sqlite' }),
      DeskObject: exports.durableObject({ storage: 'sqlite' }),
    },
    env: {
      ACCOUNT: bindings.durableObject({ worker: 'markets', exportName: 'AccountObject' }),
      DESK: bindings.durableObject({ worker: 'markets', exportName: 'DeskObject' }),
      // services/analysis (services/analysis/README.md); its secret ANALYSIS_SECRET is set at deploy.
      ANALYSIS_URL: text('ANALYSIS_URL', 'http://127.0.0.1:8791'),
      NODE_ENV: bindings.text(
        hostEnv.MARKETS_NODE_ENV || (mode === 'production' ? 'production' : 'development'),
      ),
      MARKETS_PUBLIC_URL: text('MARKETS_PUBLIC_URL'),
      DEV_LOGIN: text('DEV_LOGIN', '0'),
      SUPERADMIN_EMAILS: text('SUPERADMIN_EMAILS'),
      MARKETS_REQUIRE_APPROVAL: text('MARKETS_REQUIRE_APPROVAL'),
      GOOGLE_CLIENT_ID: text('GOOGLE_CLIENT_ID'),
      // Secrets are not declared here: a declared secret is required at every deploy, and
      // open-compute refuses an empty one. Each is optional (src/env.ts) and set only when its
      // feature is wanted: GOOGLE_CLIENT_SECRET, ANALYSIS_SECRET (README.md, Secrets).
      // Under `cf dev` only, ANALYSIS_SECRET is declared so that `.dev.vars` reaches the Worker
      // (the plugin passes only declared secrets from it).
      ...(mode === 'production' ? {} : { ANALYSIS_SECRET: bindings.secret() }),
    },
  },
}));
