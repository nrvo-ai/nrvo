// The market Worker: a thin router. Sign-in, OAuth and account ops go to the account object; desk
// ops to their team's desk object (routeOp). No web app in this project: no assets.
// There is no scheduled() and no cron: each desk object starts its own nightly run from its alarm
// (src/objects/desk.ts). On open-compute a Worker with a cron trigger gets a second deployment
// (workers/study/README.md), and nobody has confirmed that cron triggers fire there.

import { createWorkerApp } from '@nrvo/host';
import { type Env, hostConfig } from './env.ts';
import './mcp.ts';
import './ops/index.ts';
import { routerEnv } from './router.ts';

export { AccountObject } from './objects/account.ts';
export { DeskObject } from './objects/desk.ts';
export { routerEnv } from './router.ts';

// Built once per isolate from the Worker env (configuration only: no database handle).
let app: ReturnType<typeof createWorkerApp> | null = null;

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> | Response {
    app ??= createWorkerApp({ ...hostConfig(env), env: routerEnv(env) });
    return app.fetch(req, env, ctx);
  },
} satisfies ExportedHandler<Env>;
