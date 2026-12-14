// The app Worker's Hono app: security headers, sign-in and OAuth forwarded to the account object,
// MCP and RPC through the router, /healthz, then the built web app from Workers assets.

import { Hono, type MiddlewareHandler } from 'hono';
import { assertHostConfig, type HostConfig } from './config.ts';
import { mcpRoutes } from './mcp.ts';
import { accountStub, type RouterEnv } from './router.ts';
import { rpcRoutes } from './rpc.ts';

/** `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin` on every response. */
export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  // A response from a Durable Object or the assets binding has immutable headers: set them on a
  // copy (cleared first, so Hono does not merge the old response's headers in twice).
  const res = new Response(c.res.body, c.res);
  res.headers.set('X-Content-Type-Options', 'nosniff');
  res.headers.set('Referrer-Policy', 'same-origin');
  c.res = undefined;
  c.res = res;
};

/** Paths the account object serves (sign-in, OAuth, its discovery and consent API). */
export const ACCOUNT_PATHS = ['/auth/*', '/oauth/*', '/.well-known/oauth-*', '/api/oauth/*'];

export interface WorkerAppConfig extends HostConfig {
  env: RouterEnv;
  /** The Workers assets binding serving the built web app (its SPA fallback included). */
  assets?: Fetcher;
}

export function createWorkerApp(config: WorkerAppConfig): Hono {
  const { env, assets } = assertHostConfig(config);
  const app = new Hono();
  app.use('*', securityHeaders);
  app.get('/healthz', (c) => c.json({ ok: true }));
  for (const path of ACCOUNT_PATHS)
    app.all(path, (c) => (accountStub(env.ACCOUNT) as unknown as Fetcher).fetch(c.req.raw));
  app.route('/', mcpRoutes(env, config));
  app.route('/', rpcRoutes(env));
  app.all('*', (c) => (assets ? assets.fetch(c.req.raw) : c.notFound()));
  return app;
}
