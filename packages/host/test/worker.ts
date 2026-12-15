// The test Worker: an account object, a team object and the host's router in front of them.

import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import {
  ACCOUNT_NAME,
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
  /** The outbox tests' receiver: records messages, or refuses them while failing. */
  async receive(kind: string, payload: unknown): Promise<void> {
    if (this.#held) await this.#held.promise;
    if (await this.ctx.storage.get<boolean>('test:failing')) throw new Error('unavailable');
    const got = (await this.ctx.storage.get<unknown[]>('test:received')) ?? [];
    await this.ctx.storage.put('test:received', [...got, { kind, payload }]);
  }
  async received(): Promise<{ kind: string; payload: unknown }[]> {
    return (await this.ctx.storage.get('test:received')) ?? [];
  }
  #held: { promise: Promise<void>; resolve: () => void } | null = null;
  /** Hold every delivery until `release` (a delivery in flight, for the outbox tests). */
  hold(): void {
    let resolve = () => {};
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    this.#held = { promise, resolve };
  }
  release(): void {
    this.#held?.resolve();
    this.#held = null;
  }
  async setFailing(on: boolean): Promise<void> {
    await this.ctx.storage.put('test:failing', on);
  }
}

export class TestTeamObject extends ScopedObjectBase<Cloudflare.Env> {
  migrate(): Promise<void> {
    return migrate(this.db as never, teamSet);
  }
  protected override deliver(kind: string, payload: unknown): Promise<void> {
    const env = this.env as Cloudflare.Env;
    return env.ACCOUNT.get(env.ACCOUNT.idFromName(ACCOUNT_NAME)).receive(kind, payload);
  }

  // A deadline of the object's own, beside the outbox's (outbox.test.ts).
  async setOwnAlarm(at: number | null): Promise<void> {
    await this.ctx.storage.put('test:ownAlarm', at);
  }
  protected override async ownAlarmAt(): Promise<number | null> {
    return (await this.ctx.storage.get<number | null>('test:ownAlarm')) ?? null;
  }
  protected override async onAlarm(): Promise<void> {
    const n = (await this.ctx.storage.get<number>('test:alarms')) ?? 0;
    await this.ctx.storage.put('test:alarms', n + 1);
    await this.ctx.storage.put('test:ownAlarm', null);
  }
  ownAlarms(): Promise<number> {
    return this.ctx.storage.get<number>('test:alarms').then((n) => n ?? 0);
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
