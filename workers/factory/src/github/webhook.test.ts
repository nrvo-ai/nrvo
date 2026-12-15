// POST /hooks/github: verified, stored in the account object, one GitHubEventFlow per delivery
// (instance id = the delivery id).

import { env, introspectWorkflowInstance, SELF } from 'cloudflare:test';
import { createHmac } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { allowlist, type Env, settings } from '../env.ts';
import { installations, webhookDeliveries } from '../schema.ts';
import { account, inAccount } from '../test/helpers.ts';
import { GITHUB_WEBHOOK_ROUTE, handleGitHubWebhook, verifySignature } from './webhook.ts';

// The Worker's GITHUB_WEBHOOK_SECRET in the test pool (vitest.config.ts).
const SECRET = 'whsec_test';

const sign = (body: string, secret = SECRET) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

/** A delivery through the Worker; the body is read, as every pool response must be. */
async function post(body: string, headers: Record<string, string>) {
  const res = await SELF.fetch(`http://localhost${GITHUB_WEBHOOK_ROUTE}`, {
    method: 'POST',
    body,
    headers,
  });
  return { status: res.status, json: (await res.json()) as unknown };
}

const stored = () => inAccount((db) => db.select().from(webhookDeliveries));

describe('github webhook', () => {
  it('rejects a bad signature', async () => {
    const body = JSON.stringify({ action: 'created' });
    const res = await post(body, {
      'X-GitHub-Event': 'issue_comment',
      'X-GitHub-Delivery': 'd-bad',
      'X-Hub-Signature-256': sign(body, 'other'),
    });
    expect(res.status).toBe(401);
    expect(await stored()).toHaveLength(0);
  });

  it('answers 503 with no secret and 400 with no delivery id', async () => {
    const body = '{}';
    const res503 = await handleGitHubWebhook(
      new Request('http://x/hooks/github', {
        method: 'POST',
        body,
        headers: { 'X-GitHub-Delivery': 'x' },
      }),
      { ...env, GITHUB_WEBHOOK_SECRET: undefined },
    );
    expect(res503.status).toBe(503);
    await res503.text();
    const res = await post(body, { 'X-Hub-Signature-256': sign(body) });
    expect(res.status).toBe(400);
    expect(await stored()).toHaveLength(0);
  });

  it('starts one Workflow per delivery, its id the delivery id', async () => {
    await using flow = await introspectWorkflowInstance(env.GITHUB_EVENT_FLOW, 'd-1');
    const body = JSON.stringify({ action: 'created', comment: { body: 'hi' } });
    const res = await post(body, {
      'X-GitHub-Event': 'issue_comment',
      'X-GitHub-Delivery': 'd-1',
      'X-Hub-Signature-256': sign(body),
    });
    expect(res.status).toBe(202);
    expect(res.json).toEqual({ ok: true });
    const rows = await stored();
    expect(rows).toMatchObject([{ id: 'd-1', event: 'issue_comment', installationId: null }]);
    // It names no installation: nothing to apply, and the stored payload is forgotten.
    await flow.waitForStatus('complete');
    expect(await flow.getOutput()).toBe('skipped: issue_comment names no installation');
    expect(await account().delivery('d-1')).toBeNull();
  });

  it('drops a repeated delivery id', async () => {
    await using flow = await introspectWorkflowInstance(env.GITHUB_EVENT_FLOW, 'd-2');
    const body = JSON.stringify({ action: 'created' });
    const headers = {
      'X-GitHub-Event': 'issue_comment',
      'X-GitHub-Delivery': 'd-2',
      'X-Hub-Signature-256': sign(body),
    };
    expect((await post(body, headers)).status).toBe(202);
    const again = await post(body, headers);
    // Idempotent: the delivery has its Workflow already.
    expect(again.status).toBe(200);
    expect(again.json).toEqual({ ok: true, duplicate: true });
    expect(await stored()).toHaveLength(1);
    await flow.waitForStatus('complete');
  });

  it('a delivery stored but never started gets its Workflow when GitHub sends it again', async () => {
    await using flow = await introspectWorkflowInstance(env.GITHUB_EVENT_FLOW, 'd-3');
    const body = JSON.stringify({ action: 'created' });
    expect(await account().recordDelivery('d-3', 'issue_comment', body, null)).toBe(true);
    const res = await post(body, {
      'X-GitHub-Event': 'issue_comment',
      'X-GitHub-Delivery': 'd-3',
      'X-Hub-Signature-256': sign(body),
    });
    expect(res.status).toBe(202);
    await flow.waitForStatus('complete');
  });

  it('a create refused as already existing answers 200, never 500', async () => {
    const created: unknown[] = [];
    const flow = {
      get: async () => {
        throw new Error('instance.not_found');
      },
      create: async (opts: unknown) => {
        created.push(opts);
        throw new Error('instance.already_exists');
      },
    } as unknown as Workflow;
    const body = JSON.stringify({ action: 'created', installation: { id: 42 } });
    const res = await handleGitHubWebhook(
      new Request('http://x/hooks/github', {
        method: 'POST',
        body,
        headers: {
          'X-GitHub-Event': 'issues',
          'X-GitHub-Delivery': 'd-4',
          'X-Hub-Signature-256': sign(body),
        },
      }),
      { ...env, GITHUB_WEBHOOK_SECRET: SECRET, GITHUB_EVENT_FLOW: flow },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, duplicate: true });
    // The instance id is the delivery id; the payload is not a param (it stays in the account).
    expect(created).toEqual([{ id: 'd-4', params: { deliveryId: 'd-4' } }]);
    const [row] = await inAccount((db) =>
      db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, 'd-4')),
    );
    expect(row).toMatchObject({ event: 'issues', installationId: '42' });
  });

  it('a Workflow that cannot be started leaves no delivery behind, so a redelivery starts clean', async () => {
    const failing = {
      get: async () => {
        throw new Error('instance.not_found');
      },
      create: async () => {
        throw new Error('workflows unavailable');
      },
    } as unknown as Workflow;
    const body = JSON.stringify({ action: 'created' });
    const headers = {
      'X-GitHub-Event': 'issue_comment',
      'X-GitHub-Delivery': 'd-5',
      'X-Hub-Signature-256': sign(body),
    };
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await handleGitHubWebhook(
      new Request('http://x/hooks/github', { method: 'POST', body, headers }),
      { ...env, GITHUB_WEBHOOK_SECRET: SECRET, GITHUB_EVENT_FLOW: failing },
    );
    log.mockRestore();
    expect(res.status).toBe(500);
    await res.text();
    expect(await stored()).toEqual([]);
    expect(await account().delivery('d-5')).toBeNull();
    // GitHub (or a person) delivers it again: stored afresh and started.
    await using flow = await introspectWorkflowInstance(env.GITHUB_EVENT_FLOW, 'd-5');
    expect((await post(body, headers)).status).toBe(202);
    await flow.waitForStatus('complete');
    expect(await stored()).toMatchObject([{ id: 'd-5' }]);
  });

  it('verifySignature rejects missing and malformed headers', () => {
    expect(verifySignature('s', 'x', undefined)).toBe(false);
    expect(verifySignature('s', 'x', 'sha256=zz')).toBe(false);
    expect(verifySignature('s', 'x', sign('x', 's'))).toBe(true);
  });

  it('refuses a body over 25 MB before reading it', async () => {
    const before = (await stored()).length;
    const body = '{}';
    const res = await handleGitHubWebhook(
      new Request('http://x/hooks/github', {
        method: 'POST',
        body,
        headers: {
          'X-GitHub-Event': 'issue_comment',
          'X-GitHub-Delivery': 'd-big',
          'X-Hub-Signature-256': sign(body),
          'Content-Length': String(26 * 1024 * 1024),
        },
      }),
      { ...env, GITHUB_WEBHOOK_SECRET: SECRET },
    );
    expect(res.status).toBe(413);
    await res.text();
    expect(await stored()).toHaveLength(before);
  });

  it('stores a payload larger than one SQLite row in pieces', async () => {
    // Emoji are two UTF-16 units: a piece boundary must never split one.
    const big = JSON.stringify({ action: 'x', blob: `a${'😀'.repeat(1024 * 1024)}é` });
    expect(await account().recordDelivery('d-large', 'push', big, '42')).toBe(true);
    expect((await account().delivery('d-large'))?.payload).toBe(big);
  });
});

describe('lockdown', () => {
  /** The Worker's env with the lists set as in production; Workflows recorded, not started. */
  function lockedEnv(over: Partial<Env> = {}) {
    const started: string[] = [];
    const e = {
      ...env,
      FACTORY_GITHUB_ACCOUNTS: 'nrvo-ai',
      FACTORY_GITHUB_USERS: 'kwcantrell',
      GITHUB_APP_SLUG: 'nrvo-factory',
      GITHUB_EVENT_FLOW: {
        create: async ({ id }: { id: string }) => void started.push(id),
        get: async () => {
          throw new Error('not found');
        },
      } as unknown as Workflow,
      ...over,
    } as Env;
    return { env: e, started };
  }

  let n = 0;
  const deliver = async (e: Env, event: string, body: Record<string, unknown>, id = `l-${++n}`) => {
    const raw = JSON.stringify(body);
    const req = new Request(`http://localhost${GITHUB_WEBHOOK_ROUTE}`, {
      method: 'POST',
      body: raw,
      headers: {
        'X-GitHub-Event': event,
        'X-GitHub-Delivery': id,
        'X-Hub-Signature-256': sign(raw),
      },
    });
    const res = await handleGitHubWebhook(req, e);
    return { status: res.status, json: (await res.json()) as unknown, id };
  };
  // Real deliveries name only the installation id (GitHub's "simple installation"); its account
  // comes from the row the installation event stored. 61 = nrvo-ai, 62 = other-org, 69 = unknown.
  const ids: Record<string, number> = { 'nrvo-ai': 61, 'other-org': 62, unknown: 69 };
  const from = (sender: string | null, acct: string | null = 'nrvo-ai') => ({
    action: 'created',
    ...(acct === null ? {} : { installation: { id: ids[acct.toLowerCase()] } }),
    ...(sender === null ? {} : { sender: { login: sender } }),
  });
  const recorded = (id: string) =>
    inAccount((db) => db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, id)));

  beforeEach(async () => {
    await inAccount((db) =>
      db
        .insert(installations)
        .values([
          { id: '61', teamId: null, accountLogin: 'NRVO-AI', accountType: 'Organization' },
          { id: '62', teamId: null, accountLogin: 'other-org', accountType: 'Organization' },
        ])
        .onConflictDoNothing(),
    );
  });

  it('allowlist parses lists, * and unset', () => {
    expect(allowlist('X', ' nrvo-ai, ,NRVO-AI2 ', false)).toEqual(['nrvo-ai', 'nrvo-ai2']);
    expect(allowlist('X', '*', true)).toBe('*');
    expect(allowlist('X', undefined, false)).toBe('*');
    expect(() => allowlist('X', undefined, true)).toThrow(/X is not set/);
    expect(() => allowlist('X', ' ', true)).toThrow(/X is not set/);
  });

  it('production refuses to run without the lists', () => {
    const prod = { ...env, NODE_ENV: 'production', FACTORY_PUBLIC_URL: 'https://f.example' };
    expect(() => settings({ ...prod, FACTORY_GITHUB_USERS: '*' } as Env)).toThrow(
      /FACTORY_GITHUB_ACCOUNTS is not set/,
    );
    expect(() => settings({ ...prod, FACTORY_GITHUB_ACCOUNTS: '*' } as Env)).toThrow(
      /FACTORY_GITHUB_USERS is not set/,
    );
    expect(
      settings({ ...prod, FACTORY_GITHUB_ACCOUNTS: 'nrvo-ai', FACTORY_GITHUB_USERS: '*' } as Env)
        .allow,
    ).toEqual({ accounts: ['nrvo-ai'], users: '*' });
  });

  it('stores deliveries from the allowed user, the App and CI', async () => {
    const { env: e, started } = lockedEnv();
    for (const [event, body] of [
      ['issue_comment', from('KWCantrell')],
      ['pull_request', from('nrvo-factory[bot]')],
      ['check_suite', from('github-actions[bot]')],
      [
        'installation',
        { ...from('kwcantrell'), installation: { id: 63, account: { login: 'nrvo-ai' } } },
      ],
      [
        'installation',
        { ...from('another-owner'), installation: { id: 61, account: { login: 'nrvo-ai' } } },
      ],
      [
        'installation_repositories',
        { ...from('another-owner'), installation: { id: 61, account: { login: 'nrvo-ai' } } },
      ],
    ] as const) {
      const r = await deliver(e, event, body);
      expect([event, r.status, r.json]).toEqual([event, 202, { ok: true }]);
      expect(await recorded(r.id)).toHaveLength(1);
    }
    expect(started).toHaveLength(6);
  });

  it('drops everything else and stores nothing', async () => {
    const { env: e, started } = lockedEnv();
    const noApp = lockedEnv({ GITHUB_APP_SLUG: '' }).env;
    const cases: Array<[Env, string, Record<string, unknown>]> = [
      [e, 'issue_comment', from('someone')],
      [e, 'issue_comment', from('kwcantrell', 'other-org')],
      [e, 'issue_comment', from(null)],
      [e, 'issue_comment', from('kwcantrell', null)],
      [e, 'issue_comment', from('kwcantrell', 'unknown')],
      [
        e,
        'installation',
        { ...from('kwcantrell'), installation: { id: 62, account: { login: 'other-org' } } },
      ],
      [noApp, 'pull_request', from('[bot]')],
    ];
    for (const [env, event, body] of cases) {
      const r = await deliver(env, event, body);
      expect([r.status, r.json]).toEqual([202, { ok: true, ignored: true }]);
      expect(await recorded(r.id)).toEqual([]);
    }
    expect(started).toEqual([]);
  });

  it('* lets anyone through, and a dropped delivery can be stored later', async () => {
    const locked = lockedEnv();
    const dropped = await deliver(locked.env, 'issue_comment', from('someone'), 'again');
    expect(dropped.json).toEqual({ ok: true, ignored: true });
    const open = lockedEnv({ FACTORY_GITHUB_ACCOUNTS: '*', FACTORY_GITHUB_USERS: '*' });
    expect((await deliver(open.env, 'issue_comment', from('someone', 'other-org'))).json).toEqual({
      ok: true,
    });
    expect((await deliver(open.env, 'issue_comment', from('someone', null))).json).toEqual({
      ok: true,
    });
    expect((await deliver(open.env, 'issue_comment', from('someone'), 'again')).json).toEqual({
      ok: true,
    });
    expect(open.started).toHaveLength(3);
  });

  it('stores only the fields Factory routes on for a CI result', async () => {
    const { env: e } = lockedEnv();
    const body = {
      ...from('outsider'),
      action: 'completed',
      repository: {
        id: 7,
        full_name: 'nrvo-ai/web',
        html_url: 'https://github.com/nrvo-ai/web',
        description: 'x',
      },
      check_suite: {
        id: 5,
        head_sha: 'abc',
        conclusion: 'failure',
        pull_requests: [{ number: 3, head: { ref: 'b' } }],
        app: { slug: 'github-actions', name: 'GitHub Actions', description: 'x' },
        head_commit: { message: 'secret text', author: { name: 'O', email: 'o@x.io' } },
      },
    };
    const r = await deliver(e, 'check_suite', body);
    expect(r.json).toEqual({ ok: true });
    const d = await account().delivery(r.id);
    expect(JSON.parse(d!.payload)).toEqual({
      action: 'completed',
      installation: { id: 61 },
      repository: { id: 7, full_name: 'nrvo-ai/web', html_url: 'https://github.com/nrvo-ai/web' },
      check_suite: {
        id: 5,
        head_sha: 'abc',
        conclusion: 'failure',
        pull_requests: [{ number: 3 }],
        app: { slug: 'github-actions', name: 'GitHub Actions' },
      },
    });
  });
});
