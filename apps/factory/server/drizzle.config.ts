// Factory's migrations: generated from the kernel's and Factory's own table definitions.
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: ['../../../packages/kernel-pg/src/schema.ts', './src/schema.ts'],
  out: './drizzle',
  dbCredentials: {
    url:
      process.env.FACTORY_DATABASE_URL ??
      'postgres://autologger:autologger@localhost:54349/factory',
  },
});
