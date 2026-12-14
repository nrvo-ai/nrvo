import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { attachWebSockets } from '@nrvo/host-node/ws';
import { backfillWikiLinks } from '@nrvo/knowledge';
import { listenForRemote } from './core/bus.ts';
import { db } from './db/client.ts';
import { runMigrations } from './db/migrate.ts';
import { env } from './env.ts';
import { createApp } from './http/app.ts';
import { loadOps } from './kernel.ts';
import './ws/session.ts';
import './ws/show.ts';
import './ws/companion.ts';
import './mcp/index.ts';

await runMigrations();
// Index [[links]] and citations of wiki pages saved before those indexes existed (one query when none are).
const wikiIndexed = await backfillWikiLinks(db);
console.log(`wiki link/citation index: backfilled ${wikiIndexed} pages`);
await loadOps();
await listenForRemote();

const app = createApp();
const server = serve({ fetch: app.fetch, port: env.port }, (info) => {
  console.log(`autologger listening on :${info.port} (public ${env.publicUrl})`);
}) as Server;
attachWebSockets(server);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    server.close();
    process.exit(0);
  });
}
