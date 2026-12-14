import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersConfig({
  // drizzle-kit's durable-sqlite migrations import their .sql files as text.
  plugins: [
    {
      name: 'sql-as-text',
      transform(code, id) {
        if (id.endsWith('.sql'))
          return { code: `export default ${JSON.stringify(code)};`, map: null };
      },
    },
  ],
  test: {
    // Test files not ported to the Worker yet are listed in PORTING.md and added here as they are.
    include: [
      'src/account.test.ts',
      'src/agents.test.ts',
      'src/board.test.ts',
      'src/factory.test.ts',
      'src/flows/*.test.ts',
      'src/github/*.test.ts',
      'src/inbox.test.ts',
      'src/installations.test.ts',
      'src/leads.test.ts',
      'src/objects/*.test.ts',
      'src/revert.test.ts',
    ],
    poolOptions: {
      workers: {
        main: './src/index.ts',
        miniflare: {
          compatibilityDate: '2026-09-08',
          compatibilityFlags: ['nodejs_compat'],
          durableObjects: {
            ACCOUNT: { className: 'AccountObject', useSQLite: true },
            TEAM: { className: 'TeamObject', useSQLite: true },
          },
          workflows: {
            GITHUB_EVENT_FLOW: { name: 'factory-github-event', className: 'GitHubEventFlow' },
            PR_CHECK_FLOW: { name: 'factory-pr-check', className: 'PrCheckFlow' },
          },
          bindings: {
            FACTORY_PUBLIC_URL: 'http://localhost',
            DEV_LOGIN: '0',
            // Test accounts are active at once (the default makes them wait for a superadmin).
            FACTORY_REQUIRE_APPROVAL: '0',
            SUPERADMIN_EMAILS: '',
            // The webhook tests sign their deliveries with it.
            GITHUB_WEBHOOK_SECRET: 'whsec_test',
          },
        },
      },
    },
  },
});
