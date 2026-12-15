// Transcription through the stt service (apps/stt) against a fake service on a local port: the
// job lifecycle (profile sync, submit, poll, read the run the service PUT), error codes,
// engine dispatch, and the nightly accurate re-run's selection.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { claimJob, newId, PermanentError } from '@nrvo/kernel-pg';
import { STT_CALLBACK_CHANNEL, sttSignature } from '@nrvo/transcripts';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, schema, sqlClient } from '../db/client.ts';
import { env } from '../env.ts';
import { createApp } from '../http/app.ts';
import { scrubSecrets } from '../media/stt.ts';
import {
  correctionCandidates,
  forgetCachedProfiles,
  mergeTerms,
  profileHash,
  properNouns,
  speakerName,
  spokenUrl,
  titleSpans,
  urlTerms,
} from '../transcription/profile.ts';
import { handlers } from '../worker/handlers.ts';
import { dueReruns, inRerunWindow } from '../worker/rerun.ts';
import { call, failsWith, makeUser, resetDb, setupDb, studio } from './harness.ts';

// Storage in memory: the fake service "PUTs" its result here.
const objects = new Map<string, Uint8Array>();
vi.mock('../env.ts', async (orig) => {
  const mod = await orig<typeof import('../env.ts')>();
  return {
    ...mod,
    transcriptionConfigured: true,
    sttConfigured: true,
    deepgramConfigured: true,
    storageConfigured: true,
    env: { ...mod.env, deepgramApiKey: 'test', stt: { ...mod.env.stt, jobTimeoutMin: 1 } },
  };
});
vi.mock('@nrvo/kernel-pg/storage', async (orig) => ({
  ...(await orig<typeof import('@nrvo/kernel-pg/storage')>()),
  presignServerGet: async (key: string, opts?: { ttlSec?: number }) =>
    `http://s3.test/get/${key}?ttl=${opts?.ttlSec ?? 3600}&X-Amz-Signature=s3cr3tsig`,
  presignServerPut: async (key: string) => `http://s3.test/put/${encodeURIComponent(key)}`,
  getObjectBytes: async (key: string) => objects.get(key) ?? null,
  getObjectStream: async () => ({ body: null, size: 0 }),
  putObjectBody: async (key: string, body: Uint8Array) => {
    objects.set(key, body);
  },
  deleteObject: async (key: string) => {
    objects.delete(key);
  },
}));
vi.mock('../media/stt.ts', async (orig) => ({
  ...(await orig<typeof import('../media/stt.ts')>()),
  sttPollDelayMs: () => 1,
}));
vi.mock('../media/deepgram.ts', async (orig) => ({
  ...(await orig<typeof import('../media/deepgram.ts')>()),
  transcribeAudio: async () => ({
    metadata: { duration: 2 },
    results: {
      utterances: [
        {
          start: 0,
          end: 1,
          speaker: 0,
          transcript: 'From Deepgram.',
          words: ['From', 'Deepgram.'].map((w, i) => ({
            word: w,
            punctuated_word: w,
            start: i * 0.5,
            end: i * 0.5 + 0.4,
            speaker: 0,
          })),
        },
      ],
    },
  }),
}));

// ── the fake stt service ─────────────────────────────────────
type Scenario =
  | 'ok'
  | 'internal'
  | 'audio_unreadable'
  | 'profile_stale_once'
  | 'invalid_run'
  | 'running'
  | 'leaky'
  | 'accurate';
let scenario: Scenario = 'ok';
const profilePuts: { id: string; body: { vocabulary: { term: string }[] } }[] = [];
const jobRequests: Record<string, unknown>[] = [];
const cancels: string[] = [];
const jobs = new Map<string, { req: Record<string, unknown>; polls: number; failed?: boolean }>();
let profileVersion = 0;
let lastProfile = '';
let staleServed = false;
/** What the fake service's runs say (default: "Hello from stt <quality> today"). */
let runText: string | undefined;
/** The speakers the fake service's runs report (default: one cluster, no voice). */
let runSpeakers: Record<string, unknown>[] | undefined;

function runFor(text: string, quality: string) {
  const words = text.split(' ');
  return {
    schema: 'transcript-run/1',
    model: 'stt-v1',
    modelVersion: quality === 'accurate' ? 'nemotron-test' : 'parakeet-test',
    profileVersion,
    durationSec: words.length,
    words: {
      text: words,
      start: words.map((_, i) => i),
      end: words.map((_, i) => i + 0.8),
      conf: words.map(() => 0.9),
      spk: words.map(() => 0),
      flags: words.map((_, i) => (i === 0 ? 32 : 0)),
    },
    speakers: runSpeakers ?? [{ cluster: 0, talkSec: words.length }],
    speakerModel: 'titanet-test',
    spans: [],
  };
}

let server: Server;
beforeAll(async () => {
  await setupDb();
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.headers.authorization !== 'Bearer t0ken')
      return send(401, { error: { code: 'unauthorized', message: 'bad token' } });
    const url = req.url ?? '';
    const prof = /^\/v1\/profiles\/(.+)$/.exec(url);
    if (prof && req.method === 'PUT') {
      profilePuts.push({ id: decodeURIComponent(prof[1]!), body });
      const s = JSON.stringify(body);
      if (s !== lastProfile) profileVersion++;
      lastProfile = s;
      return send(200, { version: profileVersion });
    }
    if (url === '/v1/jobs' && req.method === 'POST') {
      jobRequests.push(body);
      const jobId = `sj_${jobRequests.length}`;
      jobs.set(jobId, { req: body, polls: 0 });
      return send(202, { jobId, etaSec: 5 });
    }
    const cancel = /^\/v1\/jobs\/([^/]+)\/cancel$/.exec(url);
    if (cancel && req.method === 'POST') {
      cancels.push(cancel[1]!);
      return send(200, { jobId: cancel[1], status: 'cancelled' });
    }
    const st = /^\/v1\/jobs\/([^/]+)$/.exec(url);
    if (st && req.method === 'GET') {
      const j = jobs.get(st[1]!);
      if (!j) return send(404, { error: { code: 'not_found', message: 'no such job' } });
      j.polls++;
      if (j.polls < 2 || scenario === 'running')
        return send(200, {
          jobId: st[1],
          status: 'running',
          progress: 0.5,
          stage: 'transcribing',
          etaSec: 3,
        });
      const fail = (code: string) =>
        send(200, {
          jobId: st[1],
          status: 'failed',
          progress: 1,
          error: { code, message: `${code} happened` },
        });
      if (scenario === 'internal') return fail('internal');
      if (scenario === 'audio_unreadable') return fail('audio_unreadable');
      if (scenario === 'leaky')
        return send(200, {
          jobId: st[1],
          status: 'failed',
          progress: 1,
          error: {
            code: 'audio_fetch_failed',
            message: `GET ${(j.req.audio as { url: string }).url} answered 403; X-Amz-Credential%3DAKIA123`,
          },
        });
      if (scenario === 'profile_stale_once' && !staleServed) {
        staleServed = true;
        return fail('profile_stale');
      }
      const put = decodeURIComponent(
        String((j.req.result as { putUrl: string }).putUrl).split('/put/')[1]!,
      );
      const quality = String(j.req.quality ?? 'fast');
      const run =
        scenario === 'invalid_run'
          ? { schema: 'transcript-run/1', model: 'stt-v1', words: { text: ['a'], start: [0] } }
          : runFor(runText ?? `Hello from stt ${quality} today`, quality);
      objects.set(put, gzipSync(JSON.stringify(run)));
      return send(200, { jobId: st[1], status: 'done', progress: 1, model: 'stt-v1@test' });
    }
    send(404, { error: { code: 'not_found', message: url } });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  (env.stt as { url?: string; token?: string }).url = `http://127.0.0.1:${port}`;
  (env.stt as { url?: string; token?: string }).token = 't0ken';
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(async () => {
  await resetDb();
  scenario = 'ok';
  staleServed = false;
  runText = undefined;
  runSpeakers = undefined;
  profilePuts.length = 0;
  jobRequests.length = 0;
  cancels.length = 0;
  jobs.clear();
  objects.clear();
  lastProfile = '';
  forgetCachedProfiles();
});

async function seedRecording(sessionId: string, startSec = 0) {
  const id = newId('aud');
  await db.insert(schema.audioSegments).values({
    id,
    sessionId,
    ordinal: 1,
    startSec,
    mimeType: 'audio/mpeg',
    origin: 'file',
    objectKey: `sessions/${sessionId}/audio/${id}`,
    status: 'ready',
  });
  return id;
}
async function transcribeJob(sessionId: string, payload: Record<string, unknown>) {
  const [job] = await db
    .insert(schema.jobs)
    .values({ id: newId('job'), kind: 'transcribe', sessionId, payload })
    .returning();
  return job!;
}
const activeRuns = (sessionId: string) =>
  db
    .select()
    .from(schema.sttRuns)
    .where(eq(schema.sttRuns.sessionId, sessionId))
    .then((rs) => rs.filter((r) => r.active));

async function sttStudio() {
  const s = await studio();
  await call(s.owner, 'sessions.update', {
    sessionId: s.session.id,
    title: 'Ep. 9 w/ Daymond John',
    keyTerms: ['Shark Tank'],
  });
  const show = await call(s.owner, 'shows.update', {
    showId: s.show.id,
    transcriptionEngine: 'stt',
    keyTerms: ['Late Night'],
  });
  return { ...s, show };
}

describe('stt transcription', () => {
  it('syncs the profile, submits, polls and stores the run as the active transcript', async () => {
    const { owner, team, show, session } = await sttStudio();
    expect(show.transcriptionEngine).toBe('stt');
    expect(show.transcriptionQuality).toBe('fast');
    const audId = await seedRecording(session.id);
    const note = await handlers.transcribe.run(
      await transcribeJob(session.id, { segmentId: audId }),
    );
    expect(note).toMatch(/stt stt-v1@parakeet-test \(fast\), profile v1/);

    expect(profilePuts).toHaveLength(1);
    expect(profilePuts[0]!.id).toBe(team.id);
    expect(profilePuts[0]!.body.vocabulary.map((t) => t.term)).toContain('Late Night');
    const req = jobRequests[0] as {
      profile: { id: string; version: number };
      sessionTerms: string[];
      quality: string;
      audio: { url: string };
      result: { putUrl: string };
      idempotencyKey: string;
    };
    expect(req.profile).toEqual({ id: team.id, version: 1 });
    expect(req.sessionTerms).toEqual(
      expect.arrayContaining(['Shark Tank', 'Late Night', 'Daymond John']),
    );
    expect(req.quality).toBe('fast');
    expect(req.audio.url).toContain(`/get/sessions/${session.id}/audio/${audId}`);
    // The service may start the job hours later: the audio URL outlives its queue (12 h).
    expect(req.audio.url).toContain('ttl=43200');
    expect(req.result.putUrl).toContain('/put/');
    expect(req.idempotencyKey).toBeTruthy();

    const [run] = await activeRuns(session.id);
    expect(run!.quality).toBe('fast');
    expect(run!.model).toBe('stt-v1');
    const text = await call(owner, 'transcript.text', { sessionId: session.id });
    expect(JSON.stringify(text)).toContain('Hello from stt fast today');

    // Nothing changed: the next job reuses the profile without a PUT.
    await handlers.transcribe.run(await transcribeJob(session.id, { segmentId: audId }));
    expect(profilePuts).toHaveLength(1);
  });

  it('keeps edits across an accurate re-transcription (one-off quality override)', async () => {
    const { owner, session } = await sttStudio();
    const audId = await seedRecording(session.id);
    await handlers.transcribe.run(await transcribeJob(session.id, { segmentId: audId }));
    await call(owner, 'transcript.edit', {
      sessionId: session.id,
      edits: [{ fromSec: 0, toSec: 5, find: 'today', replace: 'tonight' }],
    });
    await handlers.transcribe.run(
      await transcribeJob(session.id, { segmentId: audId, quality: 'accurate' }),
    );
    const [run] = await activeRuns(session.id);
    expect(run!.quality).toBe('accurate');
    const text = JSON.stringify(await call(owner, 'transcript.text', { sessionId: session.id }));
    expect(text).toContain('Hello from stt accurate tonight');
  });

  it('re-sends the profile and resubmits on profile_stale', async () => {
    const { session } = await sttStudio();
    scenario = 'profile_stale_once';
    const audId = await seedRecording(session.id);
    const job = await transcribeJob(session.id, { segmentId: audId });
    await handlers.transcribe.run(job);
    expect(profilePuts).toHaveLength(2);
    expect(jobRequests).toHaveLength(2);
    expect((await activeRuns(session.id)).length).toBe(1);
    // The resubmit count is in the payload, so a restarted worker keeps the idempotency keys.
    const [row] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, job.id));
    expect((row!.payload as { stt: { resubmits: number } }).stt.resubmits).toBe(1);
    expect(String(jobRequests[0]!.idempotencyKey)).toMatch(/:0$/);
    expect(String(jobRequests[1]!.idempotencyKey)).toMatch(/:1$/);
  });

  it('finishes a retry whose run an earlier attempt already stored', async () => {
    const { session } = await sttStudio();
    const audId = await seedRecording(session.id);
    const job = await transcribeJob(session.id, { segmentId: audId });
    await handlers.transcribe.run(job);
    const [row] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, job.id));
    // As if the job failed after the commit (queueing the embed job) and the queue retried it.
    expect(await handlers.transcribe.run(row!)).toMatch(/already stored/);
    expect(jobRequests).toHaveLength(1);
    expect((await activeRuns(session.id)).length).toBe(1);
  });

  it('measures the timeout from the first submit, across restarts', async () => {
    const { session } = await sttStudio();
    scenario = 'running';
    const audId = await seedRecording(session.id);
    const job = await transcribeJob(session.id, { segmentId: audId });
    const run = handlers.transcribe.run(job).catch((e) => e);
    await vi.waitFor(() => expect(jobRequests).toHaveLength(1));
    // A resumed attempt (worker restarted) whose service job was submitted 2 min ago: the
    // 1 min deadline has passed, so it cancels instead of polling for another minute.
    const resumed = {
      ...job,
      payload: {
        segmentId: audId,
        stt: { runId: newId('run'), jobId: 'sj_1', submittedAt: Date.now() - 120_000 },
      },
    };
    const err = await handlers.transcribe.run(resumed).catch((e) => e);
    expect(err).toBeInstanceOf(PermanentError);
    expect(String(err.message)).toContain('STT_JOB_TIMEOUT_MIN');
    expect(cancels).toContain('sj_1');
    expect(jobRequests).toHaveLength(1);
    await db.delete(schema.audioSegments).where(eq(schema.audioSegments.id, audId));
    await run;
  });

  it('cancels the service job when the recording is deleted while it runs', async () => {
    const { owner, session } = await sttStudio();
    scenario = 'running';
    const audId = await seedRecording(session.id);
    const run = handlers.transcribe.run(await transcribeJob(session.id, { segmentId: audId }));
    await vi.waitFor(async () => {
      const [row] = await db.select().from(schema.jobs).where(eq(schema.jobs.kind, 'transcribe'));
      expect((row!.payload as { stt?: { jobId?: string } }).stt?.jobId).toBe('sj_1');
    });
    // The job row is still 'queued' here (the test runs the handler directly): mark it running.
    await db.update(schema.jobs).set({ status: 'running' });
    await call(owner, 'media.delete', { segmentId: audId });
    expect(await run).toBe('Audio segment was deleted');
    expect(cancels.filter((c) => c === 'sj_1').length).toBeGreaterThanOrEqual(2); // op + poll
  });

  it('fails for good on a permanent error code and keeps the previous transcript', async () => {
    const { session } = await sttStudio();
    const audId = await seedRecording(session.id);
    await handlers.transcribe.run(await transcribeJob(session.id, { segmentId: audId }));
    const before = (await activeRuns(session.id))[0]!.id;
    scenario = 'audio_unreadable';
    const err = await handlers.transcribe
      .run(await transcribeJob(session.id, { segmentId: audId }))
      .catch((e) => e);
    expect(err).toBeInstanceOf(PermanentError);
    expect(String(err.message)).toContain('audio_unreadable');
    expect((await activeRuns(session.id))[0]!.id).toBe(before);
  });

  it('scrubs presigned URLs out of service errors before they are thrown or stored', async () => {
    const { session } = await sttStudio();
    scenario = 'leaky';
    const audId = await seedRecording(session.id);
    const err = await handlers.transcribe
      .run(await transcribeJob(session.id, { segmentId: audId }))
      .catch((e) => e);
    expect(err).toBeInstanceOf(PermanentError);
    expect(String(err.message)).toContain('audio_fetch_failed');
    expect(String(err.message)).toContain('http://s3.test/get/');
    expect(String(err.message)).not.toMatch(/s3cr3tsig|AKIA123|ttl=/);
    expect(
      scrubSecrets(
        'fetch https://s3.example.com/b/k?X-Amz-Algorithm=AWS4&X-Amz-Signature=abc failed; X-Amz-Signature=def',
      ),
    ).toBe('fetch https://s3.example.com/b/k?[redacted] failed; X-Amz-Signature=[redacted]');
  });

  it('says in the server log that STT_TOKEN is wrong on a 401', async () => {
    const { session } = await sttStudio();
    const audId = await seedRecording(session.id);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    (env.stt as { token?: string }).token = 'wrong';
    try {
      const err = await handlers.transcribe
        .run(await transcribeJob(session.id, { segmentId: audId }))
        .catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(logged.mock.calls.flat().join(' ')).toMatch(/401.*STT_TOKEN/);
    } finally {
      (env.stt as { token?: string }).token = 't0ken';
      logged.mockRestore();
    }
  });

  it('lets the queue retry `internal`, starting a fresh service job next time', async () => {
    const { session } = await sttStudio();
    scenario = 'internal';
    const audId = await seedRecording(session.id);
    const job = await transcribeJob(session.id, { segmentId: audId });
    const err = await handlers.transcribe.run(job).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PermanentError);
    const [row] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, job.id));
    expect((row!.payload as { stt?: { jobId?: string } }).stt?.jobId).toBeUndefined();
    scenario = 'ok';
    await handlers.transcribe.run(row!);
    expect((await activeRuns(session.id)).length).toBe(1);
  });

  it('rejects a result that is not a TranscriptRun', async () => {
    const { session } = await sttStudio();
    scenario = 'invalid_run';
    const audId = await seedRecording(session.id);
    const err = await handlers.transcribe
      .run(await transcribeJob(session.id, { segmentId: audId }))
      .catch((e) => e);
    expect(err).toBeInstanceOf(PermanentError);
    expect(String(err.message)).toContain('TranscriptRun v1');
    expect(await activeRuns(session.id)).toEqual([]);
  });

  it('dispatches on engine: Deepgram by default, a session override, a job override', async () => {
    const { owner, session, show } = await studio();
    expect(show.transcriptionEngine).toBe('deepgram');
    const audId = await seedRecording(session.id);
    expect(
      await handlers.transcribe.run(await transcribeJob(session.id, { segmentId: audId })),
    ).not.toMatch(/stt/);
    expect(jobRequests).toHaveLength(0);
    await handlers.transcribe.run(
      await transcribeJob(session.id, { segmentId: audId, engine: 'stt' }),
    );
    expect(jobRequests).toHaveLength(1);
    const s = await call(owner, 'sessions.update', {
      sessionId: session.id,
      transcriptionEngine: 'stt',
      transcriptionQuality: 'accurate',
      transcriptionStyle: 'clean',
    });
    expect(s.transcriptionQuality).toBe('accurate');
    await handlers.transcribe.run(await transcribeJob(session.id, { segmentId: audId }));
    expect(jobRequests[1]).toMatchObject({ quality: 'accurate', style: 'clean' });
    await call(owner, 'sessions.update', { sessionId: session.id, transcriptionEngine: null });
    await handlers.transcribe.run(await transcribeJob(session.id, { segmentId: audId }));
    expect(jobRequests).toHaveLength(2);
  });

  it('media.retranscribe takes one-off engine and quality', async () => {
    const { owner, session } = await studio();
    const audId = await seedRecording(session.id);
    const [job] = await call(owner, 'media.retranscribe', {
      sessionId: session.id,
      engine: 'stt',
      quality: 'accurate',
    });
    const [row] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, job!.id));
    expect(row!.payload).toMatchObject({ segmentId: audId, engine: 'stt', quality: 'accurate' });
    await failsWith(
      call(owner, 'media.retranscribe', { sessionId: session.id, quality: 'fast' }),
      'conflict',
    );
  });
});

describe('nightly accurate re-run', () => {
  it('picks fast stt recordings of shows that opted in, once', async () => {
    const { owner, show, session } = await sttStudio();
    const audId = await seedRecording(session.id);
    await handlers.transcribe.run(await transcribeJob(session.id, { segmentId: audId }));
    await db.update(schema.jobs).set({ status: 'done' });
    expect(await dueReruns(db, 10)).toEqual([]); // not opted in
    await call(owner, 'shows.update', { showId: show.id, accurateRerun: true });
    const due = await dueReruns(db, 10);
    expect(due.map((d) => d.segmentId)).toEqual([audId]);
    // A queued transcription excludes it; an accurate active run does too.
    const queued = await transcribeJob(session.id, { segmentId: audId });
    expect(await dueReruns(db, 10)).toEqual([]);
    await db.delete(schema.jobs).where(eq(schema.jobs.id, queued.id));
    await handlers.transcribe.run(
      await transcribeJob(session.id, { segmentId: audId, quality: 'accurate' }),
    );
    await db.update(schema.jobs).set({ status: 'done' });
    expect(await dueReruns(db, 10)).toEqual([]);
  });

  it('claims user transcriptions before re-runs and caps running re-runs', async () => {
    const { session } = await sttStudio();
    const audId = await seedRecording(session.id);
    const cap = env.stt.rerunConcurrency;
    const hourAgo = new Date(Date.now() - 3600_000);
    for (let i = 0; i < cap + 2; i++)
      await db.insert(schema.jobs).values({
        id: newId('job'),
        kind: 'transcribe',
        sessionId: session.id,
        payload: { segmentId: audId, engine: 'stt', quality: 'accurate', rerun: true },
        runAfter: hourAgo,
        createdAt: hourAgo,
      });
    const user = await transcribeJob(session.id, { segmentId: audId });
    expect((await claimJob())!.id).toBe(user.id);
    const reruns: string[] = [];
    for (let j = await claimJob(); j; j = await claimJob()) reruns.push(j.id);
    expect(reruns).toHaveLength(cap); // the rest wait while `cap` re-runs run
  });

  it('opens a window that may cross midnight', () => {
    const at = (h: number) => new Date(2026, 0, 1, h, 30);
    expect(inRerunWindow(at(2), 2, 4)).toBe(true);
    expect(inRerunWindow(at(6), 2, 4)).toBe(false);
    expect(inRerunWindow(at(23), 22, 4)).toBe(true);
    expect(inRerunWindow(at(1), 22, 4)).toBe(true);
    expect(inRerunWindow(at(3), 22, 4)).toBe(false);
    expect(inRerunWindow(at(3), 22, 0)).toBe(false);
  });
});

describe('stt callbacks', () => {
  it('asks for signed callbacks and lets only signed ones wake the polling job', async () => {
    const { session } = await sttStudio();
    const stt = env.stt as { callbackUrl?: string };
    stt.callbackUrl = 'http://api.test';
    try {
      const job = await transcribeJob(session.id, { segmentId: await seedRecording(session.id) });
      await handlers.transcribe.run(job);
      const req = jobRequests[0] as { callback?: { url: string; secret: string } };
      expect(req.callback?.url).toBe(`http://api.test/hooks/stt/${job.id}`);
      const [row] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, job.id));
      const state = (row!.payload as { stt: { jobId: string; callbackSecret: string } }).stt;
      expect(state.callbackSecret).toBe(req.callback!.secret);

      // As if the worker still polled it: a verified callback NOTIFYs the worker.
      await db.update(schema.jobs).set({ status: 'running' }).where(eq(schema.jobs.id, job.id));
      const woken: string[] = [];
      const listening = await sqlClient.listen(STT_CALLBACK_CHANNEL, (id) => woken.push(id));
      const callback = (sttJobId: string) => JSON.stringify({ jobId: sttJobId, status: 'done' });
      const post = (jobId: string, key = state.callbackSecret, body = callback(state.jobId)) => {
        const ts = String(Math.floor(Date.now() / 1000));
        return createApp().request(`/hooks/stt/${jobId}`, {
          method: 'POST',
          body,
          headers: {
            'Content-Type': 'application/json',
            'X-STT-Timestamp': ts,
            'X-STT-Signature': sttSignature(key, ts, body),
          },
        });
      };
      expect((await post(job.id, 'not-the-secret')).status).toBe(401);
      // An unknown job answers like a bad signature (job ids are not probed).
      expect((await post('job_unknown')).status).toBe(401);
      // Verified, but about a service job this job no longer polls: nobody is woken.
      expect((await post(job.id, undefined, callback('stt_job_of_an_earlier_submit'))).status).toBe(
        204,
      );
      expect((await post(job.id)).status).toBe(204);
      expect((await post(job.id)).status).toBe(204); // repeats are harmless
      await vi.waitFor(() => expect(woken).toEqual([job.id, job.id]));
      // A job that is not running (done) wakes nobody either.
      await db.update(schema.jobs).set({ status: 'done' }).where(eq(schema.jobs.id, job.id));
      expect((await post(job.id)).status).toBe(204);
      await new Promise((r) => setTimeout(r, 200));
      expect(woken).toHaveLength(2);
      await listening.unlisten();
    } finally {
      stt.callbackUrl = undefined;
    }
  });
});

describe('voiceprints', () => {
  const voice = 'AAECAwQFBgc='; // any base64 float16 vector
  it('enrolls a named voice, sends it, names or suggests matches, and forgets it', async () => {
    const { owner, show, session } = await sttStudio();
    runSpeakers = [{ cluster: 0, talkSec: 5, embedding: voice }];
    await handlers.transcribe.run(
      await transcribeJob(session.id, { segmentId: await seedRecording(session.id) }),
    );
    // Naming the voice with consent stores it (no embedding in the change log).
    const named = await call(owner, 'transcript.edit', {
      sessionId: session.id,
      edits: [{ speakerLabel: 'Speaker 1', speaker: 'Dana Kim', enrollVoice: true }],
      compact: false,
    });
    expect(named).toMatchObject({ renamed: 1, enrolled: 1 });
    const prints = await db.select().from(schema.speakerVoiceprints);
    expect(prints).toHaveLength(1);
    expect(prints[0]).toMatchObject({
      embedding: voice,
      model: 'titanet-test',
      sourceSessionId: session.id,
      consentedBy: owner.user.id,
    });
    const logged = await db
      .select()
      .from(schema.changes)
      .where(eq(schema.changes.entity, 'speaker_voiceprint'));
    expect(logged).toHaveLength(1);
    expect(JSON.stringify(logged[0])).not.toContain(voice);
    expect(await call(owner, 'transcript.voices', { sessionId: session.id })).toEqual({
      voices: [
        {
          speaker: 'Dana Kim',
          prints: 1,
          sessions: 1,
          lastEnrolledAt: prints[0]!.consentedAt.toISOString(),
          consents: [
            {
              by: expect.any(String),
              at: prints[0]!.consentedAt.toISOString(),
            },
          ],
        },
      ],
    });

    // The next profile carries the voice.
    const dana = prints[0]!.speakerId;
    forgetCachedProfiles();
    const second = await call(owner, 'sessions.create', { showId: show.id });
    runSpeakers = [
      { cluster: 0, talkSec: 5, embedding: voice, match: { speakerId: dana, score: 0.91 } },
      {
        cluster: 1,
        talkSec: 3,
        embedding: voice,
        match: { speakerId: 'spk_other_team', score: 0.95 },
      },
    ];
    await handlers.transcribe.run(
      await transcribeJob(second.id, { segmentId: await seedRecording(second.id) }),
    );
    const sent = profilePuts.at(-1)!.body as unknown as {
      speakers: { id: string; embeddings: unknown[] }[];
    };
    expect(sent.speakers).toEqual([
      { id: dana, embeddings: [{ v: voice, model: 'titanet-test' }] },
    ]);
    // A strong match names the speaker by itself; a speaker of another team is ignored.
    const turns = await call(owner, 'transcript.get', { sessionId: second.id });
    expect(turns.map((t) => t.speaker)).toContain('Dana Kim');

    // A weaker match is only suggested: the label stays until someone confirms.
    const third = await call(owner, 'sessions.create', { showId: show.id });
    runSpeakers = [{ cluster: 0, talkSec: 5, match: { speakerId: dana, score: 0.6 } }];
    await handlers.transcribe.run(
      await transcribeJob(third.id, { segmentId: await seedRecording(third.id) }),
    );
    expect((await call(owner, 'transcript.get', { sessionId: third.id }))[0]!.speaker).toBe(
      'Speaker 1',
    );
    const review = await call(owner, 'transcript.review', {
      sessionId: third.id,
      kind: 'suggestedSpeakers',
    });
    expect(review.speakers).toEqual([
      expect.objectContaining({
        label: 'Speaker 1',
        suggested: { speaker: 'Dana Kim', score: 0.6 },
      }),
    ]);
    await call(owner, 'transcript.edit', {
      sessionId: third.id,
      edits: [{ speakerLabel: 'Speaker 1', speaker: 'Dana Kim' }],
    });
    expect((await call(owner, 'transcript.get', { sessionId: third.id }))[0]!.speaker).toBe(
      'Dana Kim',
    );

    // Forgetting deletes the prints, resends the profile without them, and cannot be undone.
    const puts = profilePuts.length;
    expect(
      await call(owner, 'transcript.forgetVoice', { sessionId: session.id, speaker: 'dana kim' }),
    ).toEqual({ speaker: 'Dana Kim', forgotten: 1, erased: 2 });
    expect(await db.select().from(schema.speakerVoiceprints)).toHaveLength(0);
    expect(await call(owner, 'transcript.voices', { sessionId: session.id })).toEqual({
      voices: [],
    });
    // The voice is gone from the stored runs too (the enrolled cluster and the one named Dana);
    // the other team's speaker keeps its vector.
    const runs = await db.select({ speakers: schema.sttRuns.speakers }).from(schema.sttRuns);
    expect(runs.flatMap((r) => r.speakers.filter((x) => x.embedding))).toEqual([
      expect.objectContaining({
        cluster: 1,
        match: expect.objectContaining({ speakerId: 'spk_other_team' }),
      }),
    ]);
    // A run finished with the old profile no longer names Dana.
    const fourth = await call(owner, 'sessions.create', { showId: show.id });
    runSpeakers = [{ cluster: 0, talkSec: 5, match: { speakerId: dana, score: 0.95 } }];
    await handlers.transcribe.run(
      await transcribeJob(fourth.id, { segmentId: await seedRecording(fourth.id) }),
    );
    expect((await call(owner, 'transcript.get', { sessionId: fourth.id }))[0]!.speaker).toBe(
      'Speaker 1',
    );
    await vi.waitFor(() => expect(profilePuts.length).toBe(puts + 1));
    expect((profilePuts.at(-1)!.body as unknown as { speakers: unknown[] }).speakers).toEqual([]);
    const [forgot] = await db
      .select()
      .from(schema.changes)
      .where(
        and(eq(schema.changes.entity, 'speaker_voiceprint'), eq(schema.changes.kind, 'delete')),
      );
    expect(JSON.stringify(forgot)).not.toContain(voice);
    await failsWith(call(owner, 'changes.revert', { changeId: forgot!.id }), 'conflict');
  });

  it('undoes an enrollment, and refuses one without a voice, a person or access', async () => {
    const { owner, session } = await sttStudio();
    const stranger = await makeUser('voice-stranger@example.com');
    await handlers.transcribe.run(
      await transcribeJob(session.id, { segmentId: await seedRecording(session.id) }),
    );
    // The default fake run carries no voice (like Deepgram's).
    await failsWith(
      call(owner, 'transcript.edit', {
        sessionId: session.id,
        edits: [{ speakerLabel: 'Speaker 1', speaker: 'Dana Kim', enrollVoice: true }],
      }),
      'bad_request',
    );
    runSpeakers = [{ cluster: 0, talkSec: 5, embedding: 'AAAA' }];
    await handlers.transcribe.run(
      await transcribeJob(session.id, { segmentId: await seedRecording(session.id, 100) }),
    );
    await failsWith(
      call(owner, 'transcript.edit', {
        sessionId: session.id,
        edits: [{ speakerLabel: 'Speaker 1', speaker: 'Speaker 7', enrollVoice: true }],
      }),
      'bad_request',
    );
    const enroll = { speakerLabel: 'Speaker 1', speaker: 'Dana Kim', enrollVoice: true };
    await failsWith(
      call(stranger, 'transcript.edit', { sessionId: session.id, edits: [enroll] }),
      'not_found',
    );
    await call(owner, 'transcript.edit', { sessionId: session.id, edits: [enroll] });
    // Voices are listed to the team's members only, and only the team's own.
    await failsWith(call(stranger, 'transcript.voices', { sessionId: session.id }), 'not_found');
    const other = await sttStudio();
    expect(await call(other.owner, 'transcript.voices', { sessionId: other.session.id })).toEqual({
      voices: [],
    });
    await failsWith(
      call(stranger, 'transcript.forgetVoice', { sessionId: session.id, speaker: 'Dana Kim' }),
      'not_found',
    );
    const [enrolled] = await db
      .select()
      .from(schema.changes)
      .where(eq(schema.changes.entity, 'speaker_voiceprint'));
    await call(owner, 'changes.revert', { changeId: enrolled!.id });
    expect(await db.select().from(schema.speakerVoiceprints)).toHaveLength(0);
  });
});

describe('profile builder', () => {
  it('extracts title spans, names, speakers and spoken URLs', () => {
    expect(
      titleSpans(
        'Ep. 28 | The 2024 Paris Olympics w/ Tom Schaar | You Be Trippin',
        'You Be Trippin',
      ),
    ).toEqual(expect.arrayContaining(['Paris Olympics', 'Tom Schaar']));
    expect(spokenUrl('hims.com/yannis')).toBe('hims dot com slash yannis');
    expect(urlTerms('shopify.com/trippin', 2)).toEqual([
      { term: 'shopify.com/trippin', weight: 2, soundsLike: ['shopify dot com slash trippin'] },
      { term: 'Shopify', weight: 2 },
    ]);
    expect(speakerName('Guest: Sam Tripoli')).toBe('Sam Tripoli');
    expect(speakerName('Speaker 3')).toBeNull();
    expect(
      properNouns([' we called Michael Rapino.', ' ask Michael Rapino now', 'Yeah. So'], 2),
    ).toEqual(['Michael Rapino']);
  });

  it('builds the same profile (and hash) whatever order the rows come in', () => {
    const terms = [
      { term: 'Expressvpn', weight: 2 },
      { term: 'ExpressVPN', weight: 2, soundsLike: ['express vpn'] },
      { term: 'expressvpn', weight: 1, soundsLike: ['express v p n'] },
      { term: 'Zed', weight: 1 },
      { term: 'alpha', weight: 1 },
      { term: 'Alpha', weight: 1 },
      { term: 'Bert', weight: 3 },
    ];
    const edits = [
      ...Array(3).fill({ from_text: 'hymns', to_text: 'Hims' }),
      ...Array(2).fill({ from_text: 'Hymns', to_text: 'Hims' }),
      ...Array(2).fill({ from_text: 'shop if I', to_text: 'Shopify' }),
      ...Array(2).fill({ from_text: 'bird', to_text: 'Bert' }),
      { from_text: 'once', to_text: 'Once' },
    ];
    const build = (t: typeof terms, e: typeof edits) =>
      profileHash({
        vocabulary: mergeTerms(t),
        speakers: [],
        corrections: correctionCandidates(e, 2).map(({ heard, meant }) => ({ heard, meant })),
        rules: [],
      });
    const shuffled = <T>(xs: T[], seed: number) =>
      xs
        .map((x, i) => ({ x, k: (i * 7919 + seed * 104729) % 1009 }))
        .sort((a, b) => a.k - b.k)
        .map((y) => y.x);
    const hash = build(terms, edits);
    for (const seed of [1, 2, 3, 4]) {
      expect(build(shuffled(terms, seed), shuffled(edits, seed))).toBe(hash);
      expect(build([...terms].reverse(), [...edits].reverse())).toBe(hash);
    }
    expect(mergeTerms(terms).map((t) => t.term)).toEqual(['Bert', 'ExpressVPN', 'Alpha', 'Zed']);
    // The cap keeps the most frequent pairs: "hymns" (5) and then "bird" before "shop if I".
    expect(correctionCandidates(edits, 2).map((c) => c.meant)).toEqual(['Hims', 'Bert']);
  });

  it('leaves out title-case chapter words the team says in lower case', async () => {
    const { owner, show, session } = await sttStudio();
    // Two transcribed sessions say "today" in lower case: an ordinary word for this team.
    const second = await call(owner, 'sessions.create', { showId: show.id });
    for (const s of [session.id, second.id]) {
      const aud = await seedRecording(s);
      await handlers.transcribe.run(await transcribeJob(s, { segmentId: aud }));
    }
    for (const title of ['Today', 'Waymo Robotaxi Mishap'])
      await db.insert(schema.topics).values({
        id: newId('top'),
        sessionId: session.id,
        startSec: 0,
        title,
        via: 'mcp',
      });
    forgetCachedProfiles(); // built minutes ago in a real worker
    await handlers.transcribe.run(
      await transcribeJob(session.id, { segmentId: await seedRecording(session.id) }),
    );
    const terms = (profilePuts.at(-1)!.body.vocabulary as { term: string }[]).map((t) => t.term);
    expect(terms).toContain('Waymo Robotaxi Mishap');
    expect(terms).not.toContain('Today');
  });

  it('keeps a doubtful chapter term only when the transcripts write it like a name', async () => {
    const { session } = await sttStudio();
    // Said once, capitalized mid-sentence: what a transcriber does with a name.
    runText = 'We flew to Zurich, then Kierkegaard spoke at the Comedy Store';
    await handlers.transcribe.run(
      await transcribeJob(session.id, { segmentId: await seedRecording(session.id) }),
    );
    for (const title of [
      'Padding',
      'Zurich',
      "Kierkegaard's",
      'NASA',
      'Nail-clipper',
      'Comedy Store',
    ])
      await db.insert(schema.topics).values({
        id: newId('top'),
        sessionId: session.id,
        startSec: 0,
        title,
        via: 'mcp',
      });
    forgetCachedProfiles();
    await handlers.transcribe.run(
      await transcribeJob(session.id, { segmentId: await seedRecording(session.id, 100) }),
    );
    const terms = (profilePuts.at(-1)!.body.vocabulary as { term: string }[]).map((t) => t.term);
    expect(terms).toEqual(
      expect.arrayContaining(['Zurich', "Kierkegaard's", 'NASA', 'Comedy Store']),
    );
    for (const t of ['Padding', 'Nail-clipper']) expect(terms).not.toContain(t);
  });

  it('drops a doubtful term said in lower case more often, keeps a name of ordinary words', async () => {
    const { session } = await sttStudio();
    // Four turns (one per recording): "holidays" twice in lower case and once capitalized
    // mid-sentence; "key" and "west" ordinary, "Key West" only ever written as a name.
    const texts = [
      'the holidays were key in the west',
      'the holidays were key in the west',
      'we flew to Key West for Holidays',
      'Holidays. That was a sentence start',
    ];
    for (const [i, text] of texts.entries()) {
      runText = text;
      const segmentId = await seedRecording(session.id, i * 100); // apart: one turn each
      await handlers.transcribe.run(await transcribeJob(session.id, { segmentId }));
    }
    for (const title of ['Holidays', 'Key West'])
      await db.insert(schema.topics).values({
        id: newId('top'),
        sessionId: session.id,
        startSec: 0,
        title,
        via: 'mcp',
      });
    forgetCachedProfiles();
    runText = undefined;
    await handlers.transcribe.run(
      await transcribeJob(session.id, { segmentId: await seedRecording(session.id, 1000) }),
    );
    const terms = (profilePuts.at(-1)!.body.vocabulary as { term: string }[]).map((t) => t.term);
    expect(terms).toContain('Key West');
    expect(terms).not.toContain('Holidays');
  });

  it('reuses a built profile for a few minutes, with corrections checked in one query', async () => {
    const { owner, show, session } = await sttStudio();
    const second = await call(owner, 'sessions.create', { showId: show.id });
    for (const s of [session.id, second.id]) {
      await handlers.transcribe.run(await transcribeJob(s, { segmentId: await seedRecording(s) }));
      await call(owner, 'transcript.edit', {
        sessionId: s,
        edits: [{ fromSec: 0, toSec: 5, find: 'fast', replace: 'FastCo' }],
      });
    }
    // The first build is cached: a new wiki person shows up only once the cache is dropped.
    await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'person',
      title: 'Daymond John',
      bodyMd: 'Shark.',
    });
    await handlers.transcribe.run(
      await transcribeJob(session.id, { segmentId: await seedRecording(session.id) }),
    );
    expect(profilePuts).toHaveLength(1);
    forgetCachedProfiles();
    await handlers.transcribe.run(
      await transcribeJob(session.id, { segmentId: await seedRecording(session.id) }),
    );
    expect(profilePuts).toHaveLength(2);
    const body = profilePuts[1]!.body as unknown as {
      vocabulary: { term: string }[];
      corrections: { heard: string; meant: string }[];
    };
    expect(body.vocabulary.map((t) => t.term)).toContain('Daymond John');
    expect(body.corrections).toEqual([{ heard: 'fast', meant: 'FastCo' }]);
  });

  it('puts sponsors from ad-read events and wiki people in the team profile', async () => {
    const { owner, show, session } = await sttStudio();
    await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'person',
      title: 'LeeAnn Kreischer',
      bodyMd: 'Bert’s wife.',
    });
    await db.insert(schema.events).values({
      id: newId('evt'),
      sessionId: session.id,
      category: 'Ad Read',
      color: '#fff',
      message: 'ExpressVPN — expressvpn.com/cave',
      source: 'operator',
    });
    // Not an ad read ("Bad Take" holds "ad" only inside a word): its URL stays out.
    await db.insert(schema.events).values({
      id: newId('evt'),
      sessionId: session.id,
      category: 'Bad Take',
      color: '#fff',
      message: 'misread zorblax.com/oops',
      source: 'operator',
    });
    const audId = await seedRecording(session.id);
    await handlers.transcribe.run(await transcribeJob(session.id, { segmentId: audId }));
    const vocab = profilePuts[0]!.body.vocabulary as { term: string; soundsLike?: string[] }[];
    const terms = vocab.map((t) => t.term);
    expect(terms).toEqual(
      expect.arrayContaining(['LeeAnn Kreischer', 'expressvpn.com/cave', 'ExpressVPN']),
    );
    expect(terms).not.toContain('zorblax.com/oops');
    expect(vocab.find((t) => t.term === 'expressvpn.com/cave')!.soundsLike).toEqual([
      'expressvpn dot com slash cave',
    ]);
  });
});
