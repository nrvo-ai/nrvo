// The stt service's signed job callbacks (contract/sttApi.ts, "Callbacks"). A callback only wakes
// the worker job polling that service job: the poll stays the source of truth, so a lost,
// repeated or replayed callback costs at most one early poll. The flow:
//
//   API process   POST /hooks/stt/<variant job id>  → acceptSttCallback: verify the signature
//                 with the secret in the job's payload, then NOTIFY STT_CALLBACK_CHANNEL
//   worker        LISTEN STT_CALLBACK_CHANNEL → sttWakeups.wake(job id) → runSttJob's wait ends

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { type DbOrTx, jobs } from '@nrvo/kernel-pg';
import { eq, sql } from 'drizzle-orm';
import {
  STT_SIGNATURE_HEADER,
  STT_SIGNATURE_MAX_AGE_SEC,
  STT_TIMESTAMP_HEADER,
  SttCallback,
  sttSignedPayload,
} from './contract/sttApi.ts';

/** Postgres NOTIFY channel: payload = the variant job id whose service job ended. */
export const STT_CALLBACK_CHANNEL = 'stt_callbacks';

/** The route the service posts to, under the variant's base URL (STT_CALLBACK_URL). */
export const STT_CALLBACK_ROUTE = '/hooks/stt/:jobId';

/** A fresh per-run HMAC key (kept in the job's payload, sent with the service job). */
export function newSttCallbackSecret(): string {
  return randomBytes(32).toString('base64url');
}

/** `sha256=<hex>` over the signed payload: what the service sends in X-STT-Signature. */
export function sttSignature(secret: string, timestamp: string, rawBody: string): string {
  return `sha256=${createHmac('sha256', secret).update(sttSignedPayload(timestamp, rawBody)).digest('hex')}`;
}

/**
 * The callback when its signature is right and its timestamp within STT_SIGNATURE_MAX_AGE_SEC
 * of now; null otherwise. `rawBody` is the request body exactly as received.
 */
export function verifySttCallback(o: {
  secret: string;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: string;
  nowSec?: number;
}): SttCallback | null {
  if (!o.timestamp || !o.signature || !/^\d{1,12}$/.test(o.timestamp)) return null;
  const now = o.nowSec ?? Date.now() / 1000;
  if (Math.abs(now - Number(o.timestamp)) > STT_SIGNATURE_MAX_AGE_SEC) return null;
  const want = Buffer.from(sttSignature(o.secret, o.timestamp, o.rawBody));
  const got = Buffer.from(o.signature);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  let body: unknown;
  try {
    body = JSON.parse(o.rawBody);
  } catch {
    return null;
  }
  const parsed = SttCallback.safeParse(body);
  return parsed.success ? parsed.data : null;
}

/**
 * Handle one callback for the variant job `jobId`: 204 when it verified (the worker is woken),
 * 401 otherwise (no such job, no callback secret, missing or bad signature: one answer, so the
 * route does not tell which job ids exist). Idempotent: it changes nothing but a NOTIFY. A
 * callback for another service job than the one the job polls now (an earlier submit), for a job
 * that is not running, or one that arrives before the worker saved the service job's id (a very
 * short job) verifies but wakes nobody: the poll still finds the job done.
 */
export async function acceptSttCallback(
  db: DbOrTx,
  jobId: string,
  req: { rawBody: string; header(name: string): string | undefined },
): Promise<204 | 401> {
  const timestamp = req.header(STT_TIMESTAMP_HEADER);
  const signature = req.header(STT_SIGNATURE_HEADER);
  if (!timestamp || !signature) return 401;
  const [row] = await db
    .select({ payload: jobs.payload, status: jobs.status })
    .from(jobs)
    .where(eq(jobs.id, jobId));
  const stt = (row?.payload as { stt?: { jobId?: string; callbackSecret?: string } } | undefined)
    ?.stt;
  if (!row || !stt?.callbackSecret) return 401;
  const cb = verifySttCallback({
    secret: stt.callbackSecret,
    timestamp,
    signature,
    rawBody: req.rawBody,
  });
  if (!cb) return 401;
  if (row.status === 'running' && cb.jobId === stt.jobId)
    await db.execute(sql`select pg_notify(${STT_CALLBACK_CHANNEL}, ${jobId})`);
  return 204;
}

/** Callback bodies are `{ jobId, status, error? }`: anything bigger is not one. */
export const MAX_CALLBACK_BODY = 16_384;

/** The body as text, or null past `max` bytes (read as it streams: chunked bodies too). */
async function readLimited(req: Request, max: number): Promise<string | null> {
  if (Number(req.headers.get('content-length') ?? 0) > max) return null;
  if (!req.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * The route handler (web-standard Request → Response) each variant mounts at STT_CALLBACK_ROUTE:
 * a non-op route, a service webhook signed with a per-job secret instead of a user's credentials.
 */
export async function handleSttCallback(
  db: DbOrTx,
  jobId: string,
  req: Request,
): Promise<Response> {
  const rawBody = await readLimited(req, MAX_CALLBACK_BODY);
  if (rawBody === null) return new Response(null, { status: 413 });
  const status = await acceptSttCallback(db, jobId, {
    rawBody,
    header: (name) => req.headers.get(name) ?? undefined,
  });
  return new Response(null, { status });
}

/**
 * Early wake-ups for polling jobs, per variant job id, in the worker process. Every worker hears
 * every NOTIFY: only jobs this process is running (between their first wait and `forget`) are
 * tracked. A wake that comes while such a job is not waiting (mid-poll) is kept, so its next
 * wait returns at once.
 */
export function createSttWakeups() {
  const waiting = new Map<string, () => void>();
  const mine = new Set<string>();
  const pending = new Set<string>();
  return {
    wake(jobId: string): void {
      const w = waiting.get(jobId);
      if (w) w();
      else if (mine.has(jobId)) pending.add(jobId);
    },
    /** Sleep `ms`, or less if the job is woken. */
    wait(jobId: string, ms: number): Promise<void> {
      mine.add(jobId);
      if (pending.delete(jobId)) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          waiting.delete(jobId);
          resolve();
        };
        const timer = setTimeout(done, ms);
        waiting.set(jobId, done);
      });
    },
    /** The job finished here: stop tracking it. */
    forget(jobId: string): void {
      mine.delete(jobId);
      pending.delete(jobId);
    },
  };
}
export type SttWakeups = ReturnType<typeof createSttWakeups>;
