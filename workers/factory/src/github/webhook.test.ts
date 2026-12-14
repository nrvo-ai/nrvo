// POST /hooks/github: verified, stored in the account object, one GitHubEventFlow per delivery
// (instance id = the delivery id).

import { env, introspectWorkflowInstance, SELF } from 'cloudflare:test';
import { createHmac } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { webhookDeliveries } from '../schema.ts';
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
