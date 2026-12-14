import { createHmac } from 'node:crypto';
import { jobs } from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { db, sqlClient } from '../db.ts';
import { allowlist, env } from '../env.ts';
import { installations, webhookDeliveries } from '../schema.ts';
import { resetDb } from '../test/helpers.ts';
import { GITHUB_WEBHOOK_ROUTE, verifySignature } from './webhook.ts';

const SECRET = 'whsec_test';
const saved = env.github.webhookSecret;

beforeAll(async () => {
  await resetDb();
});
beforeEach(() => {
  env.github.webhookSecret = SECRET;
});
afterEach(() => {
  env.github.webhookSecret = saved;
});
afterAll(async () => {
  await sqlClient.end();
});

const sign = (body: string, secret = SECRET) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

const post = (body: string, headers: Record<string, string>) =>
  createApp().request(GITHUB_WEBHOOK_ROUTE, { method: 'POST', body, headers });

const queued = () => db.select().from(jobs).where(eq(jobs.kind, 'github_event'));

describe('github webhook', () => {
  it('rejects a bad signature', async () => {
    const body = JSON.stringify({ action: 'created' });
    const res = await post(body, {
      'X-GitHub-Event': 'issue_comment',
      'X-GitHub-Delivery': 'd-bad',
      'X-Hub-Signature-256': sign(body, 'other'),
    });
    expect(res.status).toBe(401);
    expect(await queued()).toHaveLength(0);
  });

  it('answers 503 with no secret and 400 with no delivery id', async () => {
    const body = '{}';
    env.github.webhookSecret = null;
    expect((await post(body, { 'X-GitHub-Delivery': 'x' })).status).toBe(503);
    env.github.webhookSecret = SECRET;
    const res = await post(body, { 'X-Hub-Signature-256': sign(body) });
    expect(res.status).toBe(400);
    expect(await queued()).toHaveLength(0);
  });

  it('queues one job per delivery', async () => {
    const body = JSON.stringify({ action: 'created', comment: { body: 'hi' } });
    const res = await post(body, {
      'X-GitHub-Event': 'issue_comment',
      'X-GitHub-Delivery': 'd-1',
      'X-Hub-Signature-256': sign(body),
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });
    const rows = await queued();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({
      event: 'issue_comment',
      deliveryId: 'd-1',
      body: { action: 'created' },
    });
  });

  it('drops a repeated delivery id', async () => {
    await resetDb();
    const body = JSON.stringify({ action: 'created' });
    const headers = {
      'X-GitHub-Event': 'issue_comment',
      'X-GitHub-Delivery': 'd-2',
      'X-Hub-Signature-256': sign(body),
    };
    expect((await post(body, headers)).status).toBe(202);
    const again = await post(body, headers);
    expect(again.status).toBe(202);
    expect(await again.json()).toEqual({ ok: true, duplicate: true });
    expect(await queued()).toHaveLength(1);
  });

  it('verifySignature rejects missing and malformed headers', () => {
    expect(verifySignature('s', 'x', undefined)).toBe(false);
    expect(verifySignature('s', 'x', 'sha256=zz')).toBe(false);
    expect(verifySignature('s', 'x', sign('x', 's'))).toBe(true);
  });

  it('refuses a body over 25 MB before reading it', async () => {
    const before = (await queued()).length;
    const body = '{}';
    const res = await post(body, {
      'X-GitHub-Event': 'issue_comment',
      'X-GitHub-Delivery': 'd-big',
      'X-Hub-Signature-256': sign(body),
      'Content-Length': String(26 * 1024 * 1024),
    });
    expect(res.status).toBe(413);
    expect(await queued()).toHaveLength(before);
  });
});

describe('lockdown', () => {
  const saved = { github: { ...env.github }, allow: { ...env.allow } };
  beforeEach(async () => {
    await resetDb();
    env.github.webhookSecret = SECRET;
    env.allow.accounts = ['nrvo-ai'];
    env.allow.users = ['kwcantrell'];
    env.github.appSlug = 'nrvo-factory';
    await db.insert(installations).values([
      { id: '1', teamId: null, accountLogin: 'NRVO-AI', accountType: 'Organization' },
      { id: '2', teamId: null, accountLogin: 'other-org', accountType: 'Organization' },
    ]);
  });
  afterEach(() => {
    Object.assign(env.github, saved.github);
    Object.assign(env.allow, saved.allow);
  });

  let n = 0;
  const deliver = async (event: string, body: Record<string, unknown>, id = `l-${++n}`) => {
    const raw = JSON.stringify(body);
    const res = await post(raw, {
      'X-GitHub-Event': event,
      'X-GitHub-Delivery': id,
      'X-Hub-Signature-256': sign(raw),
    });
    return { status: res.status, json: await res.json(), id };
  };
  // Real deliveries name only the installation id (GitHub's "simple installation"); its account
  // comes from the row the installation event stored. 1 = nrvo-ai, 2 = other-org, 9 = unknown.
  const ids: Record<string, number> = { 'nrvo-ai': 1, 'other-org': 2, unknown: 9 };
  const from = (sender: string | null, account: string | null = 'nrvo-ai') => ({
    action: 'created',
    ...(account === null ? {} : { installation: { id: ids[account.toLowerCase()] } }),
    ...(sender === null ? {} : { sender: { login: sender } }),
  });
  const recorded = (id: string) =>
    db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, id));

  it('allowlist parses lists, * and unset', () => {
    expect(allowlist('X', ' nrvo-ai, ,NRVO-AI2 ', false)).toEqual(['nrvo-ai', 'nrvo-ai2']);
    expect(allowlist('X', '*', true)).toBe('*');
    expect(allowlist('X', undefined, false)).toBe('*');
    expect(() => allowlist('X', undefined, true)).toThrow(/X is not set/);
    expect(() => allowlist('X', ' ', true)).toThrow(/X is not set/);
  });

  it('queues deliveries from the allowed user, the App and CI', async () => {
    for (const [event, body] of [
      ['issue_comment', from('KWCantrell')],
      ['pull_request', from('nrvo-factory[bot]')],
      ['check_suite', from('github-actions[bot]')],
      [
        'installation',
        { ...from('kwcantrell'), installation: { id: 3, account: { login: 'nrvo-ai' } } },
      ],
      [
        'installation',
        { ...from('another-owner'), installation: { id: 1, account: { login: 'nrvo-ai' } } },
      ],
      [
        'installation_repositories',
        { ...from('another-owner'), installation: { id: 1, account: { login: 'nrvo-ai' } } },
      ],
    ] as const) {
      const r = await deliver(event, body);
      expect([event, r.status, r.json]).toEqual([event, 202, { ok: true }]);
    }
    expect(await queued()).toHaveLength(6);
  });

  it('drops everything else and records nothing', async () => {
    const cases: Array<[string, Record<string, unknown>, () => void]> = [
      ['issue_comment', from('someone'), () => {}],
      ['issue_comment', from('kwcantrell', 'other-org'), () => {}],
      ['issue_comment', from(null), () => {}],
      ['issue_comment', from('kwcantrell', null), () => {}],
      ['issue_comment', from('kwcantrell', 'unknown'), () => {}],
      [
        'installation',
        { ...from('kwcantrell'), installation: { id: 2, account: { login: 'other-org' } } },
        () => {},
      ],
      ['pull_request', from('[bot]'), () => (env.github.appSlug = null)],
    ];
    for (const [event, body, setup] of cases) {
      setup();
      const r = await deliver(event, body);
      expect([r.status, r.json]).toEqual([202, { ok: true, ignored: true }]);
      expect(await recorded(r.id)).toEqual([]);
    }
    expect(await queued()).toEqual([]);
  });

  it('* lets anyone through, and a dropped delivery can be queued later', async () => {
    const dropped = await deliver('issue_comment', from('someone'), 'again');
    expect(dropped.json).toEqual({ ok: true, ignored: true });
    env.allow.accounts = '*';
    env.allow.users = '*';
    expect((await deliver('issue_comment', from('someone', 'other-org'))).json).toEqual({
      ok: true,
    });
    expect((await deliver('issue_comment', from('someone', null))).json).toEqual({ ok: true });
    expect((await deliver('issue_comment', from('someone'), 'again')).json).toEqual({ ok: true });
    expect(await queued()).toHaveLength(3);
  });

  it('stores only the fields Factory routes on for a CI result', async () => {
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
    expect((await deliver('check_suite', body)).json).toEqual({ ok: true });
    const [row] = await queued();
    expect((row!.payload as { body: unknown }).body).toEqual({
      action: 'completed',
      installation: { id: 1 },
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
