// The kernel's `changes` table as a migration set for the kernel's own test object. Apps put
// src/schema.ts into their own Drizzle configs, so their sets create it too.
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'sqlite',
  driver: 'durable-sqlite',
  schema: './src/schema.ts',
  out: './test/drizzle',
});
