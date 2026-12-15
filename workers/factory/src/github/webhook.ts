// GitHub's webhook deliveries: verify the signature, check who sent it, store the delivery in the
// account object, start its Workflow (GitHubEventFlow, instance id = the delivery id), answer. The
// Workflow does the rest (a non-op route: beyond the installation, its account and the sender,
// nothing here interprets the payload).

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Env } from '../env.ts';
import { allows, settings } from '../env.ts';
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

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});
const isInstallationEvent = (event: string) =>
  event === 'installation' || event === 'installation_repositories';

/**
 * The installation's account login. Only installation events carry it; every other delivery names
 * just the installation id, so it comes from the row the installation event stored.
 */
async function accountOf(env: Env, event: string, installation: Json): Promise<string> {
  if (isInstallationEvent(event)) return str(obj(installation.account).login);
  const id = str(installation.id);
  if (!id) return '';
  return (await accountObject(env).accountOfInstallation(id)) ?? '';
}

/** A CI result keeps only what routing reads: never a commit message or its author. */
function trimCheckSuite(body: Json): Json {
  const repo = obj(body.repository);
  const suite = obj(body.check_suite);
  const app = obj(suite.app);
  return {
    action: body.action,
    installation: { id: obj(body.installation).id },
    repository: { id: repo.id, full_name: repo.full_name, html_url: repo.html_url },
    check_suite: {
      id: suite.id,
      head_sha: suite.head_sha,
      conclusion: suite.conclusion,
      pull_requests: (Array.isArray(suite.pull_requests) ? suite.pull_requests : []).map((r) => ({
        number: obj(r).number,
      })),
      app: { slug: app.slug, name: app.name },
    },
  };
}

/**
 * What to store for a delivery, or null to drop it unstored. Its installation account must be on
 * FACTORY_GITHUB_ACCOUNTS. Installation events (no one's text) then pass whoever sent them, so a
 * suspend or uninstall is never missed; a CI result (`check_suite`, sent by CI apps) passes trimmed
 * to the fields routing reads; anything else needs a sender on FACTORY_GITHUB_USERS or Factory's
 * own App.
 */
export async function acceptDelivery(env: Env, event: string, raw: unknown): Promise<Json | null> {
  const { allow, github } = settings(env);
  const body = obj(raw);
  if (allow.accounts !== '*') {
    const account = await accountOf(env, event, obj(body.installation));
    if (!allows(allow.accounts, account)) return null;
  }
  if (isInstallationEvent(event)) return body;
  if (event === 'check_suite') return trimCheckSuite(body);
  if (allow.users === '*') return body;
  const sender = str(obj(body.sender).login);
  if (!sender) return null;
  if (github.appSlug && sender.toLowerCase() === `${github.appSlug}[bot]`.toLowerCase())
    return body;
  return allows(allow.users, sender) ? body : null;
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
  // Locked down: a delivery from another account or sender is dropped before anything is stored.
  const accepted = await acceptDelivery(env, event, body);
  if (!accepted) return reply(202, { ok: true, ignored: true });
  const stored = accepted === body ? rawBody : JSON.stringify(accepted);
  const inst = body?.installation?.id;
  const installationId = inst == null ? null : String(inst);
  // The payload stays in the account object: Workflow params are too small for 25 MB.
  const fresh = await accountObject(env).recordDelivery(deliveryId, event, stored, installationId);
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
