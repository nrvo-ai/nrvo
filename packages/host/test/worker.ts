// The test Worker: an account object, a team object and the host's router in front of them.

import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import {
  AccountObjectBase,
  configureMcp,
  createWorkerApp,
  type HostConfig,
  type RouterEnv,
  ScopedObjectBase,
  teamOfTeam,
} from '../src/index.ts';
import accountSet from './drizzle/account/migrations.js';
import teamSet from './drizzle/team/migrations.js';
import { inputs } from './ops.ts';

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
  migrate(): Promise<void> {
    return migrate(this.db as never, accountSet);
  }
}

export class TestTeamObject extends ScopedObjectBase<Cloudflare.Env> {
  migrate(): Promise<void> {
    return migrate(this.db as never, teamSet);
  }
}

export const routerEnv = (env: Cloudflare.Env): RouterEnv => ({
  ACCOUNT: env.ACCOUNT,
  objects: { team: env.TEAM },
  teamOf: teamOfTeam,
});

// The app is built per request so a test can turn PostHog on (`x-test-posthog: on`); by default
// no key is set and nothing is sent.
export default {
  fetch(req: Request, env: Cloudflare.Env, ctx: ExecutionContext): Promise<Response> | Response {
    const key = req.headers.get('x-test-posthog') === 'on' ? 'phc_test' : undefined;
    const app = createWorkerApp({
      ...TEST_CONFIG,
      env: routerEnv(env),
      posthog: { key, host: 'https://ph.test' },
    });
    return app.fetch(req, env, ctx);
  },
};
