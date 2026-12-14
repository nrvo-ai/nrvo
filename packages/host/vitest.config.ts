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
    poolOptions: {
      workers: {
        main: './test/worker.ts',
        miniflare: {
          compatibilityDate: '2026-09-08',
          compatibilityFlags: ['nodejs_compat'],
          durableObjects: {
            ACCOUNT: { className: 'TestAccountObject', useSQLite: true },
            TEAM: { className: 'TestTeamObject', useSQLite: true },
          },
        },
      },
    },
  },
});
