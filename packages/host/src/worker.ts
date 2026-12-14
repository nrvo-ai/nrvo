// The app Worker's Hono app: security headers, sign-in and OAuth forwarded to the account object,
// MCP and RPC through the router, /healthz, then the built web app from Workers assets.

import { Hono, type MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { type Analytics, type AnalyticsConfig, createAnalytics } from './analytics.ts';
import { sessionTokenFromCookieHeader } from './auth.ts';
import { assertHostConfig, type HostConfig } from './config.ts';
import { mcpRoutes } from './mcp.ts';
import { crossOriginProblem, crossOriginResponse } from './origin.ts';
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

/**
 * Paths the account object serves: sign-in, the OAuth endpoints and discovery, and the consent
 * API. Listed one by one: any other path (the web app's `/oauth/consent` page, say) falls
 * through to the web app.
 */
export const ACCOUNT_PATHS = [
  '/auth/*',
  '/oauth/register',
  '/oauth/authorize',
  '/oauth/token',
  '/oauth/revoke',
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-authorization-server/mcp',
  '/api/oauth/*',
];

/** OAuth endpoints that never read the session cookie (clients call them cross-origin). */
const COOKIELESS_PATHS = new Set(['/oauth/register', '/oauth/token', '/oauth/revoke']);

export interface WorkerAppConfig extends HostConfig {
  env: RouterEnv;
  /** The Workers assets binding serving the built web app (its SPA fallback included). */
  assets?: Fetcher;
  /** PostHog settings (`app` defaults to `appName`); without a key nothing is sent. */
  posthog?: Omit<AnalyticsConfig, 'app'> & { app?: string };
}

export function createWorkerApp(
  config: WorkerAppConfig,
): Hono<{ Variables: { analytics?: Analytics } }> {
  const { env, assets, posthog } = assertHostConfig(config);
  const app = new Hono<{ Variables: { analytics?: Analytics } }>();
  app.use('*', securityHeaders);
  // One analytics handle per request: its sends ride the request's waitUntil.
  app.use('*', async (c, next) => {
    if (posthog?.key) {
      const waitUntil = (p: Promise<unknown>) => {
        try {
          c.executionCtx.waitUntil(p);
        } catch {
          // No execution context (a bare fetch call): the send is best effort.
        }
      };
      c.set('analytics', createAnalytics({ app: config.appName, ...posthog }, waitUntil));
    }
    await next();
  });
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    c.get('analytics')?.exception(err, {});
    console.error(err);
    return c.json(
      { ok: false, error: { code: 'internal', message: 'Something went wrong.' } },
      500,
    );
  });
  // Cookie-authenticated writes only from this app's own origin (origin.ts); bearer callers
  // carry no session cookie and are unaffected.
  app.use('*', async (c, next) => {
    const { method } = c.req;
    if (
      method !== 'GET' &&
      method !== 'HEAD' &&
      !COOKIELESS_PATHS.has(c.req.path) &&
      sessionTokenFromCookieHeader(config, c.req.header('cookie')) &&
      crossOriginProblem(c.req.raw, config.publicUrl)
    )
      return crossOriginResponse();
    await next();
  });
  app.get('/healthz', (c) => c.json({ ok: true }));
  for (const path of ACCOUNT_PATHS)
    app.all(path, (c) => (accountStub(env.ACCOUNT) as unknown as Fetcher).fetch(c.req.raw));
  app.route('/', mcpRoutes(env, config));
  app.route('/', rpcRoutes(env));
  app.all('*', (c) => (assets ? assets.fetch(c.req.raw) : c.notFound()));
  return app;
}
