import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersConfig({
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
