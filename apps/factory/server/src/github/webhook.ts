// GitHub's webhook deliveries: verify the signature, check who sent it, queue one job, answer.
// The worker does the rest (a non-op route, like the stt callback: beyond the installation account
// and sender, nothing here interprets the payload).

import { createHmac, timingSafeEqual } from 'node:crypto';
import { jobs, newId } from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { db } from '../db.ts';
import { allows, env } from '../env.ts';
import { installations, webhookDeliveries } from '../schema.ts';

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

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});

/**
 * The installation's account login. Only installation events carry it; every other delivery names
 * just the installation id, so it comes from the row the installation event stored.
 */
async function accountOf(event: string, installation: Json): Promise<string> {
  const named = str(obj(installation.account).login);
  if (event === 'installation' || event === 'installation_repositories') return named;
  const id = str(installation.id);
  if (!id) return '';
  const [row] = await db
    .select({ login: installations.accountLogin })
    .from(installations)
    .where(eq(installations.id, id));
  return row?.login ?? '';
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
 * What to queue for a delivery, or null to drop it unstored. Its installation account must be on
 * FACTORY_GITHUB_ACCOUNTS. Installation events (no one's text) then pass whoever sent them, so a
 * suspend or uninstall is never missed; a CI result (`check_suite`, sent by CI apps) passes trimmed
 * to the fields routing reads; anything else needs a sender on FACTORY_GITHUB_USERS or Factory's
 * own App.
 */
export async function acceptDelivery(event: string, raw: unknown): Promise<Json | null> {
  const body = obj(raw);
  if (env.allow.accounts !== '*') {
    const account = await accountOf(event, obj(body.installation));
    if (!allows(env.allow.accounts, account)) return null;
  }
  if (event === 'installation' || event === 'installation_repositories') return body;
  if (event === 'check_suite') return trimCheckSuite(body);
  if (env.allow.users === '*') return body;
  const sender = str(obj(body.sender).login);
  if (!sender) return null;
  if (env.github.appSlug && sender.toLowerCase() === `${env.github.appSlug}[bot]`.toLowerCase())
    return body;
  return allows(env.allow.users, sender) ? body : null;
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
  const accepted = await acceptDelivery(event, body);
  if (!accepted) return reply(202, { ok: true, ignored: true });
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
      payload: { event, deliveryId, body: accepted },
      actorId: null,
    });
    return true;
  });
  return reply(202, fresh ? { ok: true } : { ok: true, duplicate: true });
}
