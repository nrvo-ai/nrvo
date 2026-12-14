// GitHub's webhook deliveries: verify the signature, store the delivery in the account object,
// start its Workflow (GitHubEventFlow, instance id = the delivery id), answer. The Workflow does
// the rest (a non-op route: nothing here interprets the payload beyond its installation id).

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Env } from '../env.ts';
import { settings } from '../env.ts';
import { accountObject } from '../objects/stubs.ts';

export const GITHUB_WEBHOOK_ROUTE = '/hooks/github';

/** GitHub caps payloads at 25 MB: anything larger is refused before it is read. */
export const MAX_WEBHOOK_BYTES = 25 * 1024 * 1024;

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

const reply = (status: number, body: Record<string, unknown>) => Response.json(body, { status });
const fail = (status: number, code: string) =>
  reply(status, { ok: false, error: { code, message: code } });

/** A delivery id usable as a Workflow instance id (GitHub's are GUIDs). */
const DELIVERY_ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;

const alreadyExists = (e: unknown) => /already.?exists/i.test(String((e as Error)?.message ?? e));
const notFound = (e: unknown) => /not.?found/i.test(String((e as Error)?.message ?? e));

/** Whether the Workflow instance `id` exists. */
async function instanceExists(flow: Workflow, id: string): Promise<boolean> {
  try {
    await flow.get(id);
    return true;
  } catch (e) {
    if (notFound(e)) return false;
    throw e;
  }
}

export async function handleGitHubWebhook(req: Request, env: Env): Promise<Response> {
  const secret = settings(env).github.webhookSecret;
  if (!secret) return fail(503, 'unavailable');
  if (Number(req.headers.get('content-length') ?? 0) > MAX_WEBHOOK_BYTES)
    return fail(413, 'too_large');
  const rawBody = await req.text();
  if (rawBody.length > MAX_WEBHOOK_BYTES) return fail(413, 'too_large');
  if (!verifySignature(secret, rawBody, req.headers.get('x-hub-signature-256') ?? undefined))
    return fail(401, 'unauthorized');
  const deliveryId = req.headers.get('x-github-delivery');
  if (!deliveryId || !DELIVERY_ID.test(deliveryId)) return fail(400, 'bad_request');
  let body: { installation?: { id?: unknown } } | null;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return fail(400, 'bad_request');
  }
  const event = req.headers.get('x-github-event') ?? '';
  const inst = body?.installation?.id;
  const installationId = inst == null ? null : String(inst);
  // The payload stays in the account object: Workflow params are too small for 25 MB.
  const fresh = await accountObject(env).recordDelivery(deliveryId, event, rawBody, installationId);
  const duplicate = () => reply(200, { ok: true, duplicate: true });
  // Seen before: its Workflow exists, unless the first attempt stopped before starting it.
  if (!fresh && (await instanceExists(env.GITHUB_EVENT_FLOW, deliveryId))) return duplicate();
  try {
    await env.GITHUB_EVENT_FLOW.create({ id: deliveryId, params: { deliveryId } });
  } catch (e) {
    if (alreadyExists(e)) return duplicate();
    // Started after all (the failure came after the create): keep the delivery for it.
    if (await instanceExists(env.GITHUB_EVENT_FLOW, deliveryId).catch(() => false))
      return reply(202, { ok: true });
    // Not started: forget the delivery, so GitHub's (or a manual) redelivery starts clean.
    console.error('github webhook: could not start the delivery', (e as Error)?.message);
    await accountObject(env).dropDelivery(deliveryId);
    return fail(500, 'internal');
  }
  return reply(202, { ok: true });
}
