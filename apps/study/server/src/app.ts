// Study's HTTP app: the host's sign-in, OAuth, MCP and RPC routes, plus the built web app.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import {
  authRoutes,
  configureHost,
  type HostEnv,
  mcpRoutes,
  mountRpc,
  oauthRoutes,
  resolveActor,
} from '@nrvo/host-node';
import { newId, teamMembers, teams } from '@nrvo/kernel-pg';
import { handleSttCallback, STT_CALLBACK_ROUTE } from '@nrvo/transcripts';
import { Hono } from 'hono';
import { db } from './db.ts';
import { env, githubConfigured, isProd, storageConfigured } from './env.ts';
import './mcp.ts';
import { personalTeams } from './schema.ts';

configureHost({
  appName: 'Study',
  publicUrl: env.publicUrl,
  isProd,
  devLogin: env.devLogin,
  google: env.google,
  superadminEmails: env.superadminEmails,
  newUserStatus: env.requireApproval ? 'pending' : 'active',
  oauthScope: 'study',
  // Never al_: on one host name (localhost) AutoLogger's and Study's cookies must not collide.
  cookiePrefix: 'study_',
  // Every account gets a hidden one-person team: its personal spaces live there.
  async onUserCreated(tx, user) {
    const teamId = newId('team');
    await tx.insert(teams).values({ id: teamId, name: `${user.name || user.email} (personal)` });
    await tx.insert(teamMembers).values({ teamId, userId: user.id, role: 'owner' });
    await tx.insert(personalTeams).values({ userId: user.id, teamId });
  },
});

export function createApp(): Hono<HostEnv> {
  const app = new Hono<HostEnv>();
  app.use('*', async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'same-origin');
    await next();
  });
  app.use('/api/*', resolveActor);
  app.route('/', authRoutes);
  app.route('/', oauthRoutes);
  app.route('/', mcpRoutes);
  app.get('/healthz', (c) => c.json({ ok: true }));
  // The stt service's signed job callbacks (STT_CALLBACK_URL): verified by the transcripts
  // module, which wakes the worker job polling that service job.
  app.post(STT_CALLBACK_ROUTE, (c) => handleSttCallback(db, c.req.param('jobId'), c.req.raw));
  app.get('/api/capabilities', (c) =>
    c.json({
      ok: true,
      data: {
        googleAuth: env.google !== null,
        devLogin: env.devLogin && !isProd,
        storage: storageConfigured,
        github: githubConfigured(),
        publicUrl: env.publicUrl,
      },
    }),
  );
  mountRpc(app);
  app.all('/api/*', (c) =>
    c.json({ ok: false, error: { code: 'not_found', message: 'No such endpoint.' } }, 404),
  );
  if (env.webDist && existsSync(env.webDist)) {
    const indexHtml = readFileSync(join(env.webDist, 'index.html'), 'utf8');
    app.use('/assets/*', serveStatic({ root: env.webDist }));
    app.use('*', serveStatic({ root: env.webDist }));
    app.get('*', (c) => c.html(indexHtml));
  }
  return app;
}
