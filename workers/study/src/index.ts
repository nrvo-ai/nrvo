// Study's Worker: a thin router. Sign-in, OAuth and account ops go to the account object; space
// ops to their space's object (routeOp); the built web app (apps/study/web) comes from Workers
// assets.

import { createWorkerApp, securityHeaders } from '@nrvo/host';
import { Hono } from 'hono';
import { type Env, hostConfig, posthogConfig, settings } from './env.ts';
import './mcp.ts';
import './ops/index.ts';
import { routerEnv } from './router.ts';

export { DocFetchFlow } from './flows/docFetch.ts';
export { FeedPollFlow } from './flows/feedPoll.ts';
export { AccountObject } from './objects/account.ts';
export { SpaceObject } from './objects/space.ts';
export { TeamObject } from './objects/team.ts';
export { routerEnv } from './router.ts';

/**
 * The areas of Study this server runs. The web app hides an area that is false; Postgres Study
 * sends no `ported`, and the web app shows everything then.
 */
export const PORTED = { documents: true, wiki: true, recordings: false, exports: false } as const;

function createApp(env: Env): Hono {
  const s = settings(env);
  const ph = posthogConfig(env);
  const app = new Hono();
  app.use('/api/capabilities', securityHeaders);
  app.get('/api/capabilities', (c) =>
    c.json({
      ok: true,
      data: {
        googleAuth: s.google !== null,
        devLogin: s.devLogin && !hostConfig(env).isProd,
        storage: false,
        github: false,
        publicUrl: s.publicUrl,
        ported: PORTED,
      },
    }),
  );
  app.route(
    '/',
    createWorkerApp({ ...hostConfig(env), env: routerEnv(env), assets: env.ASSETS, posthog: ph }),
  );
  return app;
}

// Built once per isolate from the Worker env (configuration only: no database handle).
let app: Hono | null = null;

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> | Response {
    app ??= createApp(env);
    return app.fetch(req, env, ctx);
  },
} satisfies ExportedHandler<Env>;
