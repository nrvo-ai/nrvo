import { readFile } from 'node:fs/promises';
import type { Capabilities } from '@autologger/contract';
import {
  type HostEnv,
  mountRpc,
  resolveActor,
  securityHeaders,
  serveWebApp,
} from '@nrvo/host-node';
import { Hono } from 'hono';
import {
  env,
  googleConfigured,
  isProd,
  storageConfigured,
  sttConfigured,
  transcriptionConfigured,
} from '../env.ts';
import { authRoutes } from './auth.ts';
import { exportRoutes } from './exports.ts';
import { sttCallbackRoutes } from './sttCallbacks.ts';
import { uploadRoutes } from './uploads.ts';

type Env = HostEnv;

/** Where the import helper is downloaded from (apps/autologger/docs/developers/import-helper.md). */
export const IMPORTER_ROUTE = '/api/importer/autologger-import.mjs';

/** Extra route groups registered by feature modules (MCP, OAuth). */
const extraRoutes: Hono[] = [];
export function registerRoutes(routes: Hono): void {
  extraRoutes.push(routes);
}

export { bearerFrom } from '@nrvo/host-node';

export function createApp(): Hono<Env> {
  const app = new Hono<Env>();

  app.use('*', securityHeaders);

  // Resolve the caller once per request: browser cookie, else agent bearer token.
  app.use('/api/*', resolveActor);

  app.route('/', authRoutes);
  for (const r of extraRoutes) app.route('/', r);

  app.get('/healthz', (c) => c.json({ ok: true }));

  app.get('/api/capabilities', (c) =>
    c.json({
      ok: true,
      data: {
        googleAuth: googleConfigured,
        devLogin: env.devLogin && !isProd,
        storage: storageConfigured,
        transcription: transcriptionConfigured,
        stt: sttConfigured,
        youtube: env.youtubeEnabled && storageConfigured,
        publicUrl: env.publicUrl,
        landingPage: env.landingPage,
        docsUrl: env.docsUrl,
      } satisfies Capabilities,
    }),
  );

  // Bearer callers (agents using plain HTTP) get the MCP surface; browsers get the web surface.
  mountRpc(app);

  app.route('/', exportRoutes);
  app.route('/', uploadRoutes);
  app.route('/', sttCallbackRoutes);

  // The local import helper (apps/autologger/importer) as one dependency-free file: `node
  // autologger-import.mjs …` on the user's computer. A file download, not an op; no sign-in needed.
  app.get(IMPORTER_ROUTE, async (c) => {
    const body = await readFile(env.importerFile).catch(() => null);
    if (!body)
      return c.json(
        { ok: false, error: { code: 'not_found', message: 'The import helper is not bundled.' } },
        404,
      );
    return c.body(body, 200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Content-Disposition': 'attachment; filename="autologger-import.mjs"',
      'Cache-Control': 'no-cache',
    });
  });

  app.all('/api/*', (c) =>
    c.json({ ok: false, error: { code: 'not_found', message: 'No such endpoint.' } }, 404),
  );

  // Built SPA (production): static assets, then index.html for client routes.
  serveWebApp(app, env.webDist, { immutableAssets: true });

  return app;
}
