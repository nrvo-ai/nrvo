// The market Worker: a thin router. Sign-in, OAuth and account ops go to the account object; desk
// ops to their team's desk object (routeOp). No web app in this project: no assets. The nightly
// cron (cloudflare.config.ts, 22:30 UTC on weekdays) starts a full analysis run on every desk in
// use, as the system.

import { createWorkerApp, objectName } from '@nrvo/host';
import { type Env, hostConfig } from './env.ts';
import './mcp.ts';
import { accountObject } from './objects/stubs.ts';
import './ops/index.ts';
import { routerEnv } from './router.ts';
import { deskRef } from './scopes.ts';

export { AccountObject } from './objects/account.ts';
export { DeskObject } from './objects/desk.ts';
export { routerEnv } from './router.ts';

// Built once per isolate from the Worker env (configuration only: no database handle).
let app: ReturnType<typeof createWorkerApp> | null = null;

/** A full run (runs.nightly) on every desk the account's index lists, as `system:nightly`. */
async function nightlyRuns(env: Env): Promise<void> {
  const deskIds = await accountObject(env).desks();
  const results = await Promise.allSettled(
    deskIds.map((deskId) =>
      env.DESK.get(env.DESK.idFromName(objectName(deskRef(deskId)))).runSystemOp(
        deskRef(deskId),
        'runs.nightly',
        { deskId },
        'nightly',
      ),
    ),
  );
  for (const [i, r] of results.entries()) {
    const problem =
      r.status === 'rejected' ? String(r.reason) : r.value.ok ? null : r.value.error.message;
    if (problem) console.error(`nightly run of desk ${deskIds[i]} not started: ${problem}`);
  }
}

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> | Response {
    app ??= createWorkerApp({ ...hostConfig(env), env: routerEnv(env) });
    return app.fetch(req, env, ctx);
  },
  async scheduled(_event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    await nightlyRuns(env);
  },
} satisfies ExportedHandler<Env>;
