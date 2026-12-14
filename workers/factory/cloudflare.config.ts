// Factory's Worker: the router (default export), the account object, one object per team and
// the GitHub Workflows. Settings come from the environment at build time (text bindings) or are
// set as secrets at deploy.
import { bindings, defineConfig, exports } from 'cf/config';

// Read without Node's global types: this file is also loaded for Worker type inference.
const hostEnv = (Reflect.get(Reflect.get(globalThis, 'process') ?? {}, 'env') ?? {}) as Record<
  string,
  string | undefined
>;
const text = (name: string, fallback = '') => bindings.text(hostEnv[name] ?? fallback);

export default defineConfig({
  worker: {
    name: 'factory',
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-09-08',
    compatibilityFlags: ['nodejs_compat'],
    exports: {
      default: exports.worker(),
      AccountObject: exports.durableObject({ storage: 'sqlite' }),
      TeamObject: exports.durableObject({ storage: 'sqlite' }),
      GitHubEventFlow: exports.workflow({ name: 'factory-github-event' }),
      PrCheckFlow: exports.workflow({ name: 'factory-pr-check' }),
    },
    env: {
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
      NODE_ENV: text('NODE_ENV', 'production'),
      FACTORY_PUBLIC_URL: text('FACTORY_PUBLIC_URL'),
      DEV_LOGIN: text('DEV_LOGIN', '0'),
      SUPERADMIN_EMAILS: text('SUPERADMIN_EMAILS'),
      FACTORY_REQUIRE_APPROVAL: text('FACTORY_REQUIRE_APPROVAL'),
      GOOGLE_CLIENT_ID: text('GOOGLE_CLIENT_ID'),
      GITHUB_APP_ID: text('GITHUB_APP_ID'),
      GITHUB_APP_SLUG: text('GITHUB_APP_SLUG'),
      GITHUB_APP_CLIENT_ID: text('GITHUB_APP_CLIENT_ID'),
      GITHUB_API_URL: text('GITHUB_API_URL', 'https://api.github.com'),
      GOOGLE_CLIENT_SECRET: bindings.secret(),
      GITHUB_APP_PRIVATE_KEY: bindings.secret(),
      GITHUB_WEBHOOK_SECRET: bindings.secret(),
      GITHUB_APP_CLIENT_SECRET: bindings.secret(),
    },
  },
});
