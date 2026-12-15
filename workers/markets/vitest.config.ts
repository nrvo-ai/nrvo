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
    // Every test starts with the real analysis client (src/test/setup.ts); tests stub it.
    setupFiles: ['./src/test/setup.ts'],
    poolOptions: {
      workers: {
        main: './src/index.ts',
        miniflare: {
          compatibilityDate: '2026-09-08',
          compatibilityFlags: ['nodejs_compat'],
          durableObjects: {
            ACCOUNT: { className: 'AccountObject', useSQLite: true },
            DESK: { className: 'DeskObject', useSQLite: true },
          },
          bindings: {
            MARKETS_PUBLIC_URL: 'http://localhost',
            DEV_LOGIN: '0',
            // Test accounts are active at once (the default makes them wait for a superadmin).
            MARKETS_REQUIRE_APPROVAL: '0',
            SUPERADMIN_EMAILS: '',
            // Nothing listens here: a test that reaches the real client sees it unreachable.
            ANALYSIS_URL: 'http://127.0.0.1:1',
            ANALYSIS_SECRET: 'test-analysis-secret',
          },
        },
      },
    },
  },
});
