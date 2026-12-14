// Factory's HTTP app: the host's sign-in, OAuth, MCP and RPC routes, plus the built web app.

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
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { env, githubConfigured, isProd } from './env.ts';
import { GITHUB_SETUP_ROUTE, handleGitHubSetup } from './github/setup.ts';
import { GITHUB_WEBHOOK_ROUTE, handleGitHubWebhook } from './github/webhook.ts';
import './mcp.ts';
import { personalTeams } from './schema.ts';

configureHost({
  appName: 'Factory',
  publicUrl: env.publicUrl,
  isProd,
  devLogin: env.devLogin,
  google: env.google,
  superadminEmails: env.superadminEmails,
  newUserStatus: env.requireApproval ? 'pending' : 'active',
  oauthScope: 'factory',
  // Never al_ or study_: on one host name (localhost) the apps' cookies must not collide.
  cookiePrefix: 'factory_',
  // Every account gets a hidden one-person team.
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
  // GitHub's signed deliveries: verified and queued for the worker, nothing more.
  // GitHub caps payloads at 25 MB: anything larger is refused before it is read.
  app.post(
    GITHUB_WEBHOOK_ROUTE,
    bodyLimit({
      maxSize: 25 * 1024 * 1024,
      onError: (c) =>
        c.json({ ok: false, error: { code: 'too_large', message: 'Payload too large.' } }, 413),
    }),
    (c) => handleGitHubWebhook(c.req.raw),
  );
  // GitHub sends the installer back here; the claim is checked with their own GitHub token.
  app.get(GITHUB_SETUP_ROUTE, (c) => handleGitHubSetup(c.req.raw));
  app.get('/api/capabilities', (c) =>
    c.json({
      ok: true,
      data: {
        googleAuth: env.google !== null,
        devLogin: env.devLogin && !isProd,
        github: githubConfigured(),
        appSlug: env.github.appSlug,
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
