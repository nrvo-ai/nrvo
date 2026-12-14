// The test Worker: an account object, a team object and the host's router in front of them.

import {
  AccountObjectBase,
  configureMcp,
  createWorkerApp,
  type HostConfig,
  type RouterEnv,
  ScopedObjectBase,
  teamOfTeam,
} from '../src/index.ts';
import { inputs, NOTES_DDL } from './ops.ts';

export const TEST_CONFIG: HostConfig = {
  appName: 'Test',
  publicUrl: 'http://localhost',
  isProd: false,
  devLogin: true,
  google: { clientId: 'client', clientSecret: 'secret' },
  superadminEmails: [],
  newUserStatus: 'active',
  oauthScope: 'test',
  cookiePrefix: 'tst_',
};

configureMcp({
  name: 'test',
  title: 'Test',
  version: '0.0.0',
  instructions: 'Test server.',
  prompts: [],
  opInputs: inputs,
  destructive: /^$/,
});

export class TestAccountObject extends AccountObjectBase<Cloudflare.Env> {
  hostConfig(): HostConfig {
    return TEST_CONFIG;
  }
  migrate(): void {}
}

export class TestTeamObject extends ScopedObjectBase<Cloudflare.Env> {
  migrate(): void {
    this.ctx.storage.sql.exec(NOTES_DDL);
  }
}

export const routerEnv = (env: Cloudflare.Env): RouterEnv => ({
  ACCOUNT: env.ACCOUNT,
  objects: { team: env.TEAM },
  teamOf: teamOfTeam,
});

let app: ReturnType<typeof createWorkerApp> | null = null;

export default {
  fetch(req: Request, env: Cloudflare.Env): Promise<Response> | Response {
    app ??= createWorkerApp({ ...TEST_CONFIG, env: routerEnv(env) });
    return app.fetch(req);
  },
};
