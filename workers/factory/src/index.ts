// Factory's Worker: a thin router. Sign-in, OAuth and account ops go to the account object;
// team ops to their team's object (routeOp); GitHub's webhooks start a Workflow and its install
// redirect completes the claim; the built web app comes from Workers assets.

import { createWorkerApp, securityHeaders } from '@nrvo/host';
import { Hono } from 'hono';
import { type Env, githubConfigured, hostConfig, posthogConfig, settings } from './env.ts';
import { GITHUB_SETUP_ROUTE, handleGitHubSetup } from './github/setup.ts';
import { GITHUB_WEBHOOK_ROUTE, handleGitHubWebhook } from './github/webhook.ts';
import './mcp.ts';
import './ops/index.ts';
import { routerEnv } from './router.ts';

export { GitHubEventFlow } from './flows/github-event.ts';
export { PrCheckFlow } from './flows/pr-check.ts';
export { AccountObject } from './objects/account.ts';
export { TeamObject } from './objects/team.ts';

export { routerEnv } from './router.ts';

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
        github: githubConfigured(s),
        appSlug: s.github.appSlug,
        publicUrl: s.publicUrl,
        posthog: ph.key ? { key: ph.key, host: ph.host } : null,
      },
    }),
  );
  // GitHub's signed deliveries: verified, stored and handed to a Workflow, nothing more.
  app.post(GITHUB_WEBHOOK_ROUTE, (c) => handleGitHubWebhook(c.req.raw, env));
  // Where GitHub sends the installer back: completes the install claim (github/setup.ts).
  app.get(GITHUB_SETUP_ROUTE, (c) => handleGitHubSetup(c.req.raw, env));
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
