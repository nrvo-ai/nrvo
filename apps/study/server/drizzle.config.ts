// Study's migrations: generated from the kernel's, the knowledge, media and transcripts modules'
// and Study's own table definitions — the same sources AutoLogger generates from, without
// AutoLogger's tables (shows, sessions, events…). The documents module brings its own migrations (migrateDocuments).
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: [
    '../../../packages/kernel-pg/src/schema.ts',
    '../../../packages/knowledge/src/schema.ts',
    '../../../packages/media/src/schema.ts',
    '../../../packages/transcripts/src/schema.ts',
    './src/schema.ts',
  ],
  out: './drizzle',
  dbCredentials: {
    url: process.env.STUDY_DATABASE_URL ?? 'postgres://autologger:autologger@localhost:54339/study',
  },
});
