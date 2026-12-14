// GitHub's webhook deliveries: verify the signature, check who sent it, queue one job, answer.
// The worker does the rest (a non-op route, like the stt callback: beyond the installation account
// and sender, nothing here interprets the payload).

import { createHmac, timingSafeEqual } from 'node:crypto';
import { jobs, newId } from '@nrvo/kernel';
import { db } from '../db.ts';
import { allows, env } from '../env.ts';
import { webhookDeliveries } from '../schema.ts';

export const GITHUB_WEBHOOK_ROUTE = '/hooks/github';

/** True when `header` is `sha256=<hex>` of the HMAC-SHA256 of `rawBody` under `secret`. */
export function verifySignature(
  secret: string,
  rawBody: string,
  header: string | undefined,
): boolean {
  if (!header || !/^sha256=[0-9a-f]{64}$/i.test(header)) return false;
  const want = createHmac('sha256', secret).update(rawBody).digest();
  const got = Buffer.from(header.slice('sha256='.length), 'hex');
  return want.length === got.length && timingSafeEqual(want, got);
}

/**
 * Whether a delivery may be queued: its installation account is on FACTORY_GITHUB_ACCOUNTS, and its
 * sender is on FACTORY_GITHUB_USERS, is Factory's own App, or the event is a CI result
 * (`check_suite`, sent by CI apps, carrying no one's text). Anything else is dropped unstored.
 */
export function acceptDelivery(event: string, body: unknown): boolean {
  const b = (body ?? {}) as {
    installation?: { account?: { login?: unknown } };
    sender?: { login?: unknown };
  };
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  if (!allows(env.allow.accounts, str(b.installation?.account?.login))) return false;
  if (event === 'check_suite' || env.allow.users === '*') return true;
  const sender = str(b.sender?.login);
  if (!sender) return false;
  if (env.github.appSlug && sender.toLowerCase() === `${env.github.appSlug}[bot]`.toLowerCase())
    return true;
  return allows(env.allow.users, sender);
}

const reply = (status: number, body: Record<string, unknown>) => Response.json(body, { status });
const fail = (status: number, code: string) =>
  reply(status, { ok: false, error: { code, message: code } });

export async function handleGitHubWebhook(req: Request): Promise<Response> {
  const secret = env.github.webhookSecret;
  if (!secret) return fail(503, 'unavailable');
  const rawBody = await req.text();
  if (!verifySignature(secret, rawBody, req.headers.get('x-hub-signature-256') ?? undefined))
    return fail(401, 'unauthorized');
  const deliveryId = req.headers.get('x-github-delivery');
  if (!deliveryId) return fail(400, 'bad_request');
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return fail(400, 'bad_request');
  }
  const event = req.headers.get('x-github-event') ?? '';
  if (!acceptDelivery(event, body)) return reply(202, { ok: true, ignored: true });
  const fresh = await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(webhookDeliveries)
      .values({ id: deliveryId })
      .onConflictDoNothing()
      .returning({ id: webhookDeliveries.id });
    if (inserted.length === 0) return false;
    await tx.insert(jobs).values({
      id: newId('job'),
      kind: 'github_event',
      showId: null,
      payload: { event, deliveryId, body },
      actorId: null,
    });
    return true;
  });
  return reply(202, fresh ? { ok: true } : { ok: true, duplicate: true });
}
