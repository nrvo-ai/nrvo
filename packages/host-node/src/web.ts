// The parts of a variant's Hono app that are the same in every variant: baseline security
// headers and serving the built web app (static files, then index.html for client routes).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import type { Env, Hono, MiddlewareHandler } from 'hono';

/** `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin` on every response. */
export const securityHeaders: MiddlewareHandler = async (c, next) => {
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'same-origin');
  await next();
};

/**
 * Serve the built web app from `dist` (production): files under `/assets/*` (with a year-long
 * immutable cache when `immutableAssets`, for Vite's hashed file names), any other file, then
 * index.html for every other GET so client routes load. Does nothing when `dist` is unset or
 * missing (development: Vite serves the app). Mount it last.
 */
export function serveWebApp<E extends Env>(
  app: Hono<E>,
  dist: string | undefined,
  opts: { immutableAssets?: boolean } = {},
): void {
  if (!dist || !existsSync(dist)) return;
  const indexHtml = readFileSync(join(dist, 'index.html'), 'utf8');
  app.use(
    '/assets/*',
    serveStatic({
      root: dist,
      ...(opts.immutableAssets
        ? {
            onFound: (_p, c) => c.header('Cache-Control', 'public, max-age=31536000, immutable'),
          }
        : {}),
    }),
  );
  app.use('*', serveStatic({ root: dist }));
  app.get('*', (c) => c.html(indexHtml));
}
