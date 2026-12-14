import type { DbOrTx } from '@nrvo/kernel-pg';
import { describe, expect, it } from 'vitest';
import {
  createSttWakeups,
  handleSttCallback,
  MAX_CALLBACK_BODY,
  sttSignature,
  verifySttCallback,
} from './sttCallback.ts';

const secret = 'per-job-secret';
const body = '{"jobId":"j1","status":"done"}';
const now = 1_800_000_000;
const signed = (ts: number, raw = body, key = secret) => ({
  secret,
  timestamp: String(ts),
  signature: sttSignature(key, String(ts), raw),
  rawBody: raw,
  nowSec: now,
});

describe('stt callbacks', () => {
  it('accepts a callback signed with the job secret within the age window', () => {
    expect(verifySttCallback(signed(now))).toEqual({ jobId: 'j1', status: 'done' });
    expect(verifySttCallback(signed(now - 299))).not.toBeNull();
  });

  it('rejects a wrong key, a changed body, an old timestamp and missing headers', () => {
    expect(verifySttCallback(signed(now, body, 'other'))).toBeNull();
    expect(
      verifySttCallback({ ...signed(now), rawBody: body.replace('done', 'failed') }),
    ).toBeNull();
    expect(verifySttCallback(signed(now - 301))).toBeNull();
    expect(verifySttCallback(signed(now + 301))).toBeNull();
    expect(verifySttCallback({ ...signed(now), signature: undefined })).toBeNull();
    expect(verifySttCallback({ ...signed(now), timestamp: 'soon' })).toBeNull();
    // Signed, but not a callback body.
    expect(verifySttCallback(signed(now, '{"jobId":"j1","status":"running"}'))).toBeNull();
  });

  it('wakes a waiting job early, and keeps a wake that came between waits', async () => {
    const w = createSttWakeups();
    const t0 = Date.now();
    const waiting = w.wait('job_a', 10_000);
    w.wake('job_a');
    await waiting;
    expect(Date.now() - t0).toBeLessThan(1000);
    await w.wait('job_b', 1); // this worker runs job_b…
    w.wake('job_b'); // …and is mid-poll: nobody waits yet
    const t1 = Date.now();
    await w.wait('job_b', 10_000);
    expect(Date.now() - t1).toBeLessThan(1000);
    // Another worker's job (never waited on here), or a finished one: no wake is kept.
    w.wake('job_c');
    const t2 = Date.now();
    await w.wait('job_c', 60);
    expect(Date.now() - t2).toBeGreaterThanOrEqual(50);
  });

  it('answers 401 without a signature and 413 past the body limit, before reading the job', async () => {
    const db = new Proxy(
      {},
      {
        get() {
          throw new Error('the database must not be read');
        },
      },
    ) as unknown as DbOrTx;
    const post = (
      body: string | ReadableStream<Uint8Array>,
      headers: Record<string, string> = {},
    ) =>
      handleSttCallback(
        db,
        'job_x',
        new Request('http://app.test/hooks/stt/job_x', {
          method: 'POST',
          body,
          headers,
          duplex: 'half',
        } as RequestInit),
      );
    expect((await post(body)).status).toBe(401);
    const big = 'x'.repeat(MAX_CALLBACK_BODY + 1);
    expect(
      (await post(big, { 'X-STT-Timestamp': '1', 'X-STT-Signature': 'sha256=0' })).status,
    ).toBe(413);
    // Streamed without a content-length: still cut off.
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 4; i++) c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    expect(
      (await post(stream, { 'X-STT-Timestamp': '1', 'X-STT-Signature': 'sha256=0' })).status,
    ).toBe(413);
  });
});
