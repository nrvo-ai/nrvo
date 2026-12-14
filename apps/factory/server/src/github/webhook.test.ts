import { createHmac } from 'node:crypto';
import { jobs } from '@nrvo/kernel-pg';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { db, sqlClient } from '../db.ts';
import { env } from '../env.ts';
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
