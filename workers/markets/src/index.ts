// The market Worker: a thin router. Sign-in, OAuth and account ops go to the account object; desk
// ops to their team's desk object (routeOp). No web app in this project: no assets.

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
