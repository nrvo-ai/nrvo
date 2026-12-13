import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    env: {
      // Never AutoLogger's test database: Factory's migrations are a different set. CI's
      // TEST_DATABASE_URL names AutoLogger's; Factory uses a sibling database "<name>_factory"
      // (created by the tests when missing).
      FACTORY_DATABASE_URL: process.env.TEST_DATABASE_URL
        ? `${process.env.TEST_DATABASE_URL.replace(/\/?$/, '')}_factory`
        : 'postgres://autologger:autologger@localhost:54349/autologger_test_factory',
      DEV_LOGIN: '0',
      // Test accounts are active at once (the default makes them wait for a superadmin).
      FACTORY_REQUIRE_APPROVAL: '0',
      SUPERADMIN_EMAILS: '',
      GITHUB_APP_ID: '',
    },
  },
});
