// The RPC endpoint every variant serves: POST /api/rpc/:op, plus resolving the caller from the
// session cookie (browsers) or a bearer token (agents).

import { type Actor, executeOp, HTTP_STATUS, type OpName, toRpcError } from '@nrvo/kernel-pg';
import type { Context, Hono, Next } from 'hono';
import { getCookie } from 'hono/cookie';
import { actorFromSessionToken, sessionCookie } from './auth.ts';
import { actorFromBearer } from './tokens.ts';

export type HostEnv = { Variables: { actor: Actor | null } };

export function bearerFrom(header: string | undefined): string | undefined {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? '');
  return m?.[1]?.trim();
}

/** Middleware: resolve the caller once per request (session cookie first, then bearer token). */
export async function resolveActor(c: Context<HostEnv>, next: Next): Promise<void> {
  let actor = await actorFromSessionToken(getCookie(c, sessionCookie()));
  const bearer = bearerFrom(c.req.header('authorization'));
  if (!actor && bearer) actor = await actorFromBearer(bearer);
  c.set('actor', actor);
  await next();
}

/** Mount POST /api/rpc/:op. Bearer callers get the MCP surface; browsers get the web surface. */
export function mountRpc(app: Hono<HostEnv>): void {
  app.post('/api/rpc/:op', async (c) => {
    const actor = c.get('actor');
    if (!actor) {
      return c.json(
        { ok: false, error: { code: 'unauthenticated', message: 'Sign in first.' } },
        401,
      );
    }
    const input = await c.req.json().catch(() => ({}));
    const surface = actor.via === 'mcp' ? 'mcp' : 'web';
    try {
      const data = await executeOp(
        c.req.param('op') as OpName,
        input,
        actor,
        surface,
        c.req.raw.signal,
      );
      return c.json({ ok: true, data });
    } catch (e) {
      const error = toRpcError(e);
      return c.json({ ok: false, error }, HTTP_STATUS[error.code]);
    }
  });
}
