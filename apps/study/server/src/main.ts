// Study's API server: migrate, register the ops, serve HTTP.

import { serve } from '@hono/node-server';
import { listenForRemote } from '@nrvo/kernel-pg';
import { backfillWikiLinks } from '@nrvo/knowledge';
import { createApp } from './app.ts';
import { db } from './db.ts';
import { env } from './env.ts';
import { runMigrations } from './migrate.ts';

await runMigrations();
await import('./ops/index.ts');
await backfillWikiLinks(db);
// Other processes' messages (the worker's job updates) reach this process's jobs.list waits.
await listenForRemote();

const app = createApp();
const server = serve({ fetch: app.fetch, port: env.port }, (info) => {
  console.log(`study listening on :${info.port} (public ${env.publicUrl})`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    server.close();
    process.exit(0);
  });
}
