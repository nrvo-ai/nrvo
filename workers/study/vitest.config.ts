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
    include: ['src/**/*.test.ts'],
    // Jobs start no Workflow unless a test asks for one (src/test/setup.ts).
    setupFiles: ['./src/test/setup.ts'],
    poolOptions: {
      workers: {
        main: './src/index.ts',
        miniflare: {
          compatibilityDate: '2026-09-08',
          compatibilityFlags: ['nodejs_compat'],
          durableObjects: {
            ACCOUNT: { className: 'AccountObject', useSQLite: true },
            SPACE: { className: 'SpaceObject', useSQLite: true },
          },
          workflows: {
            DOC_FETCH_FLOW: { name: 'study-doc-fetch', className: 'DocFetchFlow' },
            FEED_POLL_FLOW: { name: 'study-feed-poll', className: 'FeedPollFlow' },
            FEED_SWEEP_FLOW: { name: 'study-feed-sweep', className: 'FeedSweepFlow' },
          },
          r2Buckets: ['DOCUMENTS'],
          bindings: {
            STUDY_PUBLIC_URL: 'http://localhost',
            DEV_LOGIN: '0',
            // Test accounts are active at once (the default makes them wait for a superadmin).
            STUDY_REQUIRE_APPROVAL: '0',
            SUPERADMIN_EMAILS: '',
            FETCH_URL: 'http://127.0.0.1:1',
            FETCH_SECRET: 'test-fetch-secret',
          },
        },
      },
    },
  },
});
