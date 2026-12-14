// The RPC endpoint every app serves: POST /api/rpc/:op, in the Worker. The caller is resolved in
// the account object from the session cookie (browsers) or a bearer token (agents), then the op
// runs in its home object through the router.

import { HTTP_STATUS, toRpcError } from '@nrvo/kernel';
import { Hono } from 'hono';
import type { Analytics } from './analytics.ts';
import { accountStub, type RouterEnv, routeOp } from './router.ts';

export function bearerFrom(header: string | undefined | null): string | undefined {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? '');
  return m?.[1]?.trim();
}

/** The request headers the account object resolves a caller from (cookie, authorization). */
export function credentialHeaders(req: Request): [string, string][] {
  const out: [string, string][] = [];
  for (const name of ['cookie', 'authorization']) {
    const v = req.headers.get(name);
    if (v) out.push([name, v]);
  }
  return out;
}

/**
 * POST /api/rpc/:op (Content-Type: application/json, else 415). Bearer callers get the MCP surface;
 * browsers get the web surface.
 */
export function rpcRoutes(env: RouterEnv): Hono<{ Variables: { analytics?: Analytics } }> {
  const app = new Hono<{ Variables: { analytics?: Analytics } }>();
  app.post('/api/rpc/:op', async (c) => {
    // JSON only: a plain HTML form cannot send it, so no form can post an op.
    const type = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (type !== 'application/json') {
      return c.json(
        {
          ok: false,
          error: { code: 'bad_request', message: 'Send the input as application/json.' },
        },
        415,
      );
    }
    const actor = await accountStub(env.ACCOUNT).resolveActor(credentialHeaders(c.req.raw));
    if (!actor) {
      return c.json(
        { ok: false, error: { code: 'unauthenticated', message: 'Sign in first.' } },
        401,
      );
    }
    const input = await c.req.json().catch(() => ({}));
    const surface = actor.via === 'mcp' ? 'mcp' : 'web';
    try {
      const data = await routeOp(env, c.req.param('op'), input, actor, surface, c.get('analytics'));
      return c.json({ ok: true, data });
    } catch (e) {
      const error = toRpcError(e);
      return c.json({ ok: false, error }, HTTP_STATUS[error.code]);
    }
  });
  return app;
}
