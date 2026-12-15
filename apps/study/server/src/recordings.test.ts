// Recordings in Study against real Postgres: the import trust rule (allowlisted YouTube channels),
// a fake yt-dlp download → a transcribe job against a fake apps/stt → the transcript read and
// edited → cited in a wiki page → wiki.lint resolves the citation; file uploads; permissions.
// Storage is in memory and yt-dlp is mocked: nothing reaches YouTube or S3.

import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { upsertUser } from '@nrvo/host-node';
import { type Actor, claimJob, executeOp, jobs, newId, type Surface } from '@nrvo/kernel-pg';
import { audioSegments } from '@nrvo/media/schema';
import { sttRuns, transcriptTurns } from '@nrvo/transcripts/schema';
import { eq, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const objects = new Map<string, Uint8Array>();
vi.mock('./env.ts', async (orig) => {
  const mod = await orig<typeof import('./env.ts')>();
  return { ...mod, storageConfigured: true, sttConfigured: true };
});
vi.mock('@nrvo/kernel-pg/storage', async (orig) => ({
  ...(await orig<typeof import('@nrvo/kernel-pg/storage')>()),
  requireStorage: () => {},
  presignServerGet: async (key: string) => `http://s3.test/get/${key}?X-Amz-Signature=sig`,
  presignServerPut: async (key: string) => `http://s3.test/put/${encodeURIComponent(key)}`,
  presignPlayback: async (key: string) => `http://s3.test/play/${key}`,
  presignUploadTarget: async (key: string) => ({
    uploadUrl: `http://s3.test/upload/${key}`,
    headers: {},
    expiresAt: new Date().toISOString(),
  }),
  finishUpload: async (key: string) => {
    objects.set(key, new Uint8Array([1, 2, 3]));
    return { size: 3 };
  },
  getObjectBytes: async (key: string) => objects.get(key) ?? null,
  putObjectFromFile: async (key: string) => {
    objects.set(key, new Uint8Array([1]));
    return 1;
  },
  deleteObject: async (key: string) => {
    objects.delete(key);
  },
  deletePrefix: async (prefix: string) => {
    for (const k of [...objects.keys()]) if (k.startsWith(prefix)) objects.delete(k);
    return 0;
  },
}));

// The fake yt-dlp: two channels, one of them allowlisted; a playlist with a video of each.
const TRUSTED = { channelId: 'UCtrustedtrustedtrusted1', channelHandle: '@TrustedOrg' };
const OTHER = { channelId: 'UCotherotherotherotherot', channelHandle: '@someone' };
const VIDEOS: Record<string, typeof TRUSTED> = {
  trustedVid1: TRUSTED,
  trustedVid2: TRUSTED,
  otherVideo1: OTHER,
};
// A mixed playlist on the trusted channel: one of its own videos, one the listing names no channel
// for but whose page is the trusted channel's (probed), one whose channel cannot be read at all.
const PROBED: Record<string, Partial<typeof TRUSTED>> = {
  probedVid01: TRUSTED,
  orphanVid01: {},
};
// Single videos: only a handle reported (no channel id); a community-tier channel.
const SINGLES: Record<string, Partial<typeof TRUSTED>> = {
  handleOnly1: { channelHandle: '@HandleOnly' },
  communVid01: { channelId: 'UCcommunitycommunitycomm', channelHandle: '@Commons' },
};
const downloads: string[] = [];
vi.mock('../../../../packages/media/src/youtube.ts', async (orig) => {
  const mod = await orig<typeof import('../../../../packages/media/src/youtube.ts')>();
  return {
    ...mod,
    videoInfo: async (_bin: string, url: string) => {
      const id = mod.youtubeVideoId(url)!;
      return {
        videoId: id,
        title: `Talk ${id} on the Model Context Protocol`,
        durationSec: 600,
        uploadDate: '2026-11-02',
        channelName: 'A channel',
        ...(VIDEOS[id] ?? PROBED[id] ?? SINGLES[id]),
      };
    },
    listPlaylist: async (_bin: string, url: string) =>
      url.includes('PLmixed')
        ? {
            title: 'Mixed',
            channel: { ...TRUSTED, channelName: 'Trusted' },
            entries: [
              {
                videoId: 'mixedOwn001',
                title: 'Own',
                durationSec: 60,
                available: true,
                channel: { ...TRUSTED, channelName: null },
              },
              ...Object.keys(PROBED).map((videoId) => ({
                videoId,
                title: `Talk ${videoId}`,
                durationSec: 60,
                available: true,
              })),
            ],
          }
        : {
            title: 'Conference',
            channel: { ...OTHER, channelName: 'Someone' },
            entries: Object.entries(VIDEOS).map(([videoId, ch]) => ({
              videoId,
              title: `Talk ${videoId}`,
              durationSec: 600,
              available: true,
              channel: { ...ch, channelName: null },
            })),
          },
    downloadAudio: async (_bin: string, url: string) => {
      downloads.push(url);
      const dir = await mkdtemp(join(tmpdir(), 'study-yt-'));
      await writeFile(join(dir, 'audio.m4a'), 'x');
      return {
        dir,
        path: join(dir, 'audio.m4a'),
        ext: 'm4a',
        mimeType: 'audio/mp4',
        title: 'Downloaded title',
        durationSec: 8,
        uploadDate: '2026-11-02',
        cleanup: async () => {},
      };
    },
  };
});

const { db, sqlClient } = await import('./db.ts');
const { env } = await import('./env.ts');
const { runMigrations } = await import('./migrate.ts');
const { runJob, createSlots, recover } = await import('./worker.ts');
const { sttTiming } = await import('./recordingJobs.ts');
const { createApp } = await import('./app.ts');

// ── the fake stt service ───────────────────────────────────────────────────────────────────
const TEXT = 'Welcome to the talk about the Model Context Protocol and tool use today';
const profilePuts: { id: string; terms: string[] }[] = [];
const jobRequests: Record<string, unknown>[] = [];
let server: Server;

function runFor(text: string) {
  const words = text.split(' ');
  return {
    schema: 'transcript-run/1',
    model: 'stt-test',
    modelVersion: 'parakeet-test',
    durationSec: words.length * 0.5,
    words: {
      text: words,
      start: words.map((_, i) => i * 0.5),
      end: words.map((_, i) => i * 0.5 + 0.4),
      conf: words.map(() => 0.9),
      spk: words.map(() => 0),
      flags: words.map((_, i) => (i === 0 ? 32 : 0)),
    },
    speakers: [{ cluster: 0, talkSec: words.length * 0.5 }],
    spans: [],
  };
}

async function startStt(): Promise<void> {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const url = req.url ?? '';
    const prof = /^\/v1\/profiles\/(.+)$/.exec(url);
    if (prof && req.method === 'PUT') {
      profilePuts.push({
        id: decodeURIComponent(prof[1]!),
        terms: body.vocabulary.map((t: { term: string }) => t.term),
      });
      return send(200, { version: profilePuts.length });
    }
    if (url === '/v1/jobs' && req.method === 'POST') {
      jobRequests.push(body);
      return send(202, { jobId: `sj_${jobRequests.length}`, etaSec: 1 });
    }
    const st = /^\/v1\/jobs\/sj_(\d+)$/.exec(url);
    if (st && req.method === 'GET') {
      const j = jobRequests[Number(st[1]) - 1]!;
      const put = decodeURIComponent(
        String((j.result as { putUrl: string }).putUrl).split('/put/')[1]!,
      );
      objects.set(put, gzipSync(JSON.stringify(runFor(TEXT))));
      return send(200, { jobId: `sj_${st[1]}`, status: 'done', progress: 1 });
    }
    send(404, { error: { code: 'not_found', message: url } });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  (env.stt as { url: string | null }).url = `http://127.0.0.1:${port}`;
  sttTiming.pollDelayMs = () => 1;
}

// ── helpers ────────────────────────────────────────────────────────────────────────────────

async function signUp(email: string): Promise<Actor> {
  const u = await upsertUser({ email, name: email.split('@')[0]! });
  return {
    user: { id: u.id, email: u.email, name: u.name, isSuperadmin: false, status: u.status },
    via: 'web',
    clientName: null,
    tokenId: null,
    device: null,
  };
}
const asAgent = (a: Actor): Actor => ({ ...a, via: 'mcp', clientName: 'Test Agent' });

// biome-ignore lint/suspicious/noExplicitAny: test helper over every op's output
const call = (actor: Actor, op: string, input: unknown, surface?: Surface): Promise<any> =>
  executeOp(op as never, input, actor, surface ?? (actor.via === 'mcp' ? 'mcp' : 'web'));
const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? String(e),
  );

async function drainJobs(): Promise<string[]> {
  const done: string[] = [];
  for (let i = 0; i < 20; i++) {
    const job = await claimJob();
    if (!job) break;
    await runJob(job);
    done.push(job.kind);
  }
  return done;
}

beforeAll(async () => {
  const url = new URL(process.env.STUDY_DATABASE_URL!);
  const name = url.pathname.slice(1);
  url.pathname = '/postgres';
  const admin = postgres(url.toString(), { max: 1, onnotice: () => {} });
  const [row] = await admin`select 1 from pg_database where datname = ${name}`;
  if (!row) await admin.unsafe(`create database "${name.replace(/"/g, '')}"`);
  await admin.end();
  await runMigrations();
  await db.execute(
    sql`truncate kernel.users, kernel.teams, kernel.jobs, kernel.changes, study.spaces, study.stt_profiles, documents.doc_sources, knowledge.wiki_pages, media.audio_segments, transcripts.stt_runs, transcripts.transcript_turns, transcripts.transcript_edits restart identity cascade`,
  );
  createApp();
  await import('./ops/index.ts');
  await startStt();
});

afterAll(async () => {
  await new Promise<void>((r) => server?.close(() => r()));
  await sqlClient.end();
});

describe('recordings', () => {
  it('imports a talk, transcribes it with stt and lets a wiki page cite it', async () => {
    const owner = await signUp('rec-owner@example.test');
    const agent = asAgent(owner);
    const outsider = await signUp('rec-outsider@example.test');
    const space = await call(owner, 'spaces.create', { name: 'Talks on MCP' });
    await call(owner, 'sources.save', {
      spaceId: space.id,
      add: [
        { kind: 'youtube_channel', value: 'https://www.youtube.com/@TrustedOrg', trust: 'primary' },
      ],
    });
    // A page whose title should reach the stt profile.
    await call(owner, 'wiki.upsert', {
      showId: space.id,
      kind: 'concept',
      title: 'Model Context Protocol',
      bodyMd: 'MCP connects tools.',
    });

    // Trust: an agent's import of an allowlisted channel is approved and queued …
    const ok = await call(agent, 'recordings.importYoutube', {
      spaceId: space.id,
      url: 'https://youtu.be/trustedVid1',
      keyTerms: ['Dana Kim'],
    });
    expect(ok.recording).toMatchObject({ status: 'approved', trust: 'primary', kind: 'youtube' });
    expect(ok.jobId).toBeTruthy();
    // … of any other channel it waits for a person, with nothing queued.
    const other = await call(agent, 'recordings.importYoutube', {
      spaceId: space.id,
      url: 'https://www.youtube.com/watch?v=otherVideo1',
    });
    expect(other.recording).toMatchObject({ status: 'proposed', trust: null });
    expect(other.jobId).toBeNull();
    expect(
      await codeOf(call(agent, 'recordings.approve', { recordingId: other.recording.id })),
    ).toBe('not_found'); // web only
    expect(
      await codeOf(
        call(agent, 'recordings.importYoutube', {
          spaceId: space.id,
          url: 'https://youtu.be/trustedVid1',
        }),
      ),
    ).toBe('conflict');
    // A person's import is approved whatever the channel.
    const playlistDry = await call(agent, 'recordings.importPlaylist', {
      spaceId: space.id,
      url: 'https://www.youtube.com/playlist?list=PLconf',
      dryRun: true,
    });
    expect(playlistDry.created).toEqual([
      expect.objectContaining({ videoId: 'trustedVid2', status: 'approved', recordingId: null }),
    ]);
    expect(playlistDry.skipped.map((s: { reason: string }) => s.reason)).toEqual([
      'already_imported',
      'already_imported',
    ]);

    // The worker downloads (fake yt-dlp), then transcribes through the fake stt service.
    expect(await drainJobs()).toEqual(['youtube_import', 'transcribe']);
    expect(jobRequests[0]).toMatchObject({ quality: 'fast', profile: { id: space.id } });
    expect(jobRequests[0]!.sessionTerms).toEqual(
      expect.arrayContaining(['Dana Kim', 'Model Context Protocol']),
    );
    expect(profilePuts.at(-1)!.terms).toContain('Model Context Protocol');
    const rec = await call(agent, 'recordings.get', { recordingId: ok.recording.id });
    expect(rec).toMatchObject({ transcriptStatus: 'done', publishedOn: '2026-11-02' });
    expect(rec.audio).toEqual([expect.objectContaining({ status: 'transcribed' })]);

    const text = await call(agent, 'recordings.transcript', {
      recordingId: rec.id,
      format: 'compact',
      stampEverySec: 0,
    });
    expect(text.text).toContain('Model Context Protocol');
    expect(text.transcriptStatus).toBe('done');

    // Edit a misheard word, then find it.
    const edit = await call(agent, 'recordings.editTranscript', {
      recordingId: rec.id,
      edits: [{ at: '@0.0', find: 'tool use', replace: 'tool calling' }],
    });
    expect(edit.edits).toBe(1);
    const found = await call(agent, 'recordings.findInTranscript', {
      spaceId: space.id,
      pattern: 'tool calling',
    });
    expect(JSON.stringify(found)).toContain('tool calling');
    const review = await call(agent, 'recordings.reviewTranscript', {
      recordingId: rec.id,
      kind: 'conflicts',
    });
    expect(review).toBeTruthy();

    // Cite it in a page; lint resolves the citation, and flags one past the end.
    await call(agent, 'wiki.upsert', {
      showId: space.id,
      kind: 'concept',
      title: 'Tool calling',
      bodyMd: `The talk introduces it [intro](@${rec.id}:0-3) and [later](@${rec.id}:100-120).`,
    });
    const lint = await call(agent, 'wiki.lint', { showId: space.id });
    const bad = lint.badCitations.flatMap((p: { citations?: unknown[] }) => p.citations ?? [p]);
    expect(JSON.stringify(bad)).toContain('past_end');
    expect(JSON.stringify(bad)).not.toContain('unknown_session');
    expect(JSON.stringify(bad)).not.toContain(':0-3');

    // Retranscribe keeps the edit.
    await call(agent, 'recordings.retranscribe', { recordingId: rec.id, quality: 'accurate' });
    expect(await drainJobs()).toEqual(['transcribe']);
    expect(jobRequests.at(-1)).toMatchObject({ quality: 'accurate' });
    const again = await call(agent, 'recordings.transcript', { recordingId: rec.id });
    expect(again.text).toContain('tool calling');

    // Jobs carry the recording.
    const jobList = await call(agent, 'jobs.list', {
      spaceId: space.id,
      recordingId: rec.id,
      kinds: ['youtube_import', 'transcribe'],
    });
    expect(jobList.map((j: { status: string }) => j.status)).toEqual(['done', 'done', 'done']);

    // Approving the proposed one (a person) starts its download.
    const approved = await call(owner, 'recordings.approve', { recordingId: other.recording.id });
    expect(approved.jobId).toBeTruthy();
    await drainJobs();
    expect(
      (await call(owner, 'recordings.get', { recordingId: other.recording.id })).transcriptStatus,
    ).toBe('done');

    // Outsiders see nothing.
    for (const [op, input] of [
      ['recordings.list', { spaceId: space.id }],
      ['recordings.get', { recordingId: rec.id }],
      ['recordings.transcript', { recordingId: rec.id }],
      ['recordings.importYoutube', { spaceId: space.id, url: 'https://youtu.be/trustedVid2' }],
      ['recordings.editTranscript', { recordingId: rec.id, edits: [{ at: 0, text: 'x' }] }],
      ['recordings.retranscribe', { recordingId: rec.id }],
    ] as const)
      expect(await codeOf(call(outsider, op, input))).toBe('not_found');

    // Deleting (a person, web) removes its audio and transcript; the citation then lints unknown.
    await call(owner, 'recordings.delete', { recordingId: rec.id });
    expect(await codeOf(call(agent, 'recordings.delete', { recordingId: rec.id }))).toBe(
      'not_found',
    );
    const after = await call(owner, 'wiki.lint', { showId: space.id });
    expect(JSON.stringify(after.badCitations)).toContain('unknown_session');
  });

  it('judges each playlist video by its own channel, never the playlist owner', async () => {
    const owner = await signUp('mixed-owner@example.test');
    const agent = asAgent(owner);
    const space = await call(owner, 'spaces.create', { name: 'Mixed playlist' });
    await call(owner, 'sources.save', {
      spaceId: space.id,
      add: [{ kind: 'youtube_channel', value: TRUSTED.channelId, trust: 'primary' }],
    });
    const before = downloads.length;
    const res = await call(agent, 'recordings.importPlaylist', {
      spaceId: space.id,
      url: 'https://www.youtube.com/playlist?list=PLmixed',
    });
    const status = Object.fromEntries(
      res.created.map((c: { videoId: string; status: string }) => [c.videoId, c.status]),
    );
    expect(status).toEqual({
      mixedOwn001: 'approved',
      probedVid01: 'approved',
      orphanVid01: 'proposed',
    });
    const orphan = res.created.find((c: { videoId: string }) => c.videoId === 'orphanVid01');
    expect(orphan.jobId).toBeNull();
    const rec = await call(agent, 'recordings.get', { recordingId: orphan.recordingId });
    expect(rec).toMatchObject({ status: 'proposed', trust: null, channel: null });
    await drainJobs();
    const fetched = downloads.slice(before);
    expect(fetched.some((u) => u.includes('orphanVid01'))).toBe(false);
    expect(
      fetched.filter((u) => u.includes('mixedOwn001') || u.includes('probedVid01')),
    ).toHaveLength(2);
    expect(
      (await call(agent, 'recordings.get', { recordingId: orphan.recordingId })).audio,
    ).toEqual([]);
  });

  it('keeps a slot for documents while a long transcription runs, and heartbeats it', async () => {
    const owner = await signUp('worker-owner@example.test');
    const space = await call(owner, 'spaces.create', { name: 'Worker slots' });
    const up = await call(owner, 'recordings.createUpload', {
      spaceId: space.id,
      title: 'Long lecture',
      fileName: 'long.mp3',
      mimeType: 'audio/mpeg',
      sizeBytes: 3,
    });
    const job = (kind: string, minutesAgo: number, extra: Record<string, unknown> = {}) => ({
      id: newId('job'),
      kind: kind as never,
      showId: space.id,
      sessionId: up.recording.id,
      payload: { segmentId: up.audioId },
      runAfter: new Date(Date.now() - minutesAgo * 60_000),
      createdAt: new Date(Date.now() - minutesAgo * 60_000),
      ...extra,
    });
    const long1 = job('transcribe', 3);
    const long2 = job('transcribe', 2);
    const fetch = job('doc_fetch', 1, { sessionId: null, payload: {} });
    await db.insert(jobs).values([long1, long2, fetch]);

    let finishLong: () => void = () => {};
    const ran: string[] = [];
    const slots = createSlots({
      concurrency: 2,
      recordingSlots: 1,
      heartbeatMs: 20,
      handlers: {
        transcribe: (j) => {
          ran.push(j.id);
          return new Promise((r) => {
            finishLong = () => r('long done');
          });
        },
        doc_fetch: async (j) => {
          ran.push(j.id);
          return 'fetched';
        },
      },
    });
    const status = async (id: string) => (await db.select().from(jobs).where(eq(jobs.id, id)))[0]!;

    // One transcription takes the recording slot; the doc fetch still gets the other slot.
    expect((await slots.fill()).map((j) => j.id)).toEqual([long1.id, fetch.id]);
    await slots.active.get(fetch.id)?.done;
    expect((await status(fetch.id)).status).toBe('done');
    expect((await status(long1.id)).status).toBe('running');
    // The second transcription waits for the recording slot.
    expect(await slots.fill()).toEqual([]);
    expect((await status(long2.id)).status).toBe('queued');

    // The heartbeat keeps the running job's lock fresh, so recovery leaves it alone.
    await db
      .update(jobs)
      .set({ lockedAt: new Date(Date.now() - 30 * 60_000) })
      .where(eq(jobs.id, long1.id));
    await new Promise((r) => setTimeout(r, 80));
    expect(Date.now() - (await status(long1.id)).lockedAt!.getTime()).toBeLessThan(5_000);
    await recover();
    expect((await status(long1.id)).status).toBe('running');

    finishLong();
    await slots.active.get(long1.id)?.done;
    expect((await status(long1.id)).status).toBe('done');
    expect((await slots.fill()).map((j) => j.id)).toEqual([long2.id]);
    finishLong();
    await slots.active.get(long2.id)?.done;
    expect(ran).toEqual([long1.id, fetch.id, long2.id]);

    // A transcription a dead worker left running, out of attempts: recovery fails it and marks
    // its audio failed (not left "transcribing").
    await db
      .update(audioSegments)
      .set({ status: 'transcribing' })
      .where(eq(audioSegments.id, up.audioId));
    const dead = job('transcribe', 60, {
      status: 'running',
      attempts: 3,
      lockedAt: new Date(Date.now() - 60 * 60_000),
    });
    await db.insert(jobs).values(dead);
    await recover();
    expect((await status(dead.id)).status).toBe('failed');
    const rec = await call(owner, 'recordings.get', { recordingId: up.recording.id });
    expect(rec.audio).toEqual([expect.objectContaining({ status: 'failed' })]);
    expect(rec.transcriptStatus).toBe('failed');
  });

  it('refuses to reject a recording while its download or transcription is queued', async () => {
    const owner = await signUp('reject-owner@example.test');
    const space = await call(owner, 'spaces.create', { name: 'Reject' });
    const imp = await call(owner, 'recordings.importYoutube', {
      spaceId: space.id,
      url: 'https://youtu.be/otherVideo1',
    });
    expect(imp.jobId).toBeTruthy();
    const reject = () => call(owner, 'recordings.reject', { recordingId: imp.recording.id });
    expect(await codeOf(reject())).toBe('conflict');
    expect(await drainJobs()).toEqual(['youtube_import', 'transcribe']);
    expect((await reject()).recording.status).toBe('rejected');
    expect(await codeOf(reject())).toBe('conflict'); // already rejected
  });

  it('lints citations of proposed and rejected recordings as having no transcript', async () => {
    const owner = await signUp('lint-owner@example.test');
    const agent = asAgent(owner);
    const space = await call(owner, 'spaces.create', { name: 'Lint' });
    const proposed = await call(agent, 'recordings.importYoutube', {
      spaceId: space.id,
      url: 'https://youtu.be/otherVideo1',
    });
    const rejected = await call(agent, 'recordings.importYoutube', {
      spaceId: space.id,
      url: 'https://youtu.be/trustedVid2',
    });
    expect(rejected.recording.status).toBe('proposed');
    await call(owner, 'recordings.reject', { recordingId: rejected.recording.id });
    await call(agent, 'wiki.upsert', {
      showId: space.id,
      kind: 'concept',
      title: 'Uncited',
      bodyMd: `Said [here](@${proposed.recording.id}:10-20) and [there](@${rejected.recording.id}:5-8).`,
    });
    const lint = await call(agent, 'wiki.lint', { showId: space.id });
    expect(lint.badCitations).toEqual([]);
    expect(lint.study.counts.untranscribedCitations).toBe(2);
    expect(lint.study.untranscribedCitations).toEqual([
      expect.objectContaining({
        title: 'Uncited',
        items: [
          expect.objectContaining({
            sessionId: proposed.recording.id,
            startSec: 10,
            endSec: 20,
            reason: 'no transcript (recording not approved)',
          }),
          expect.objectContaining({
            sessionId: rejected.recording.id,
            reason: 'no transcript (recording rejected)',
          }),
        ],
      }),
    ]);
  });

  it('trust tiers, handle matches, human-only decisions and a clean delete', async () => {
    const owner = await signUp('tiers-owner@example.test');
    const agent = asAgent(owner);
    const space = await call(owner, 'spaces.create', { name: 'Tiers' });
    await call(owner, 'sources.save', {
      spaceId: space.id,
      add: [
        { kind: 'youtube_channel', value: '@handleonly', trust: 'reputable' },
        { kind: 'youtube_channel', value: 'UCcommunitycommunitycomm', trust: 'community' },
      ],
    });
    // A handle matches case-insensitively even when the video reports no channel id.
    const byHandle = await call(agent, 'recordings.importYoutube', {
      spaceId: space.id,
      url: 'https://youtu.be/handleOnly1',
    });
    expect(byHandle.recording).toMatchObject({ status: 'approved', trust: 'reputable' });
    expect(byHandle.jobId).toBeTruthy();
    // A community-tier channel waits for a person.
    const community = await call(agent, 'recordings.importYoutube', {
      spaceId: space.id,
      url: 'https://youtu.be/communVid01',
    });
    expect(community.recording).toMatchObject({ status: 'proposed', trust: 'community' });
    expect(community.jobId).toBeNull();
    expect(community.recording.note).toContain('community');
    // A proposed recording is not transcribed, not even on request.
    expect(
      await codeOf(call(agent, 'recordings.retranscribe', { recordingId: community.recording.id })),
    ).toBe('bad_request');
    // Agents cannot make trust decisions (the ops are not on MCP, and refuse an MCP actor).
    for (const op of ['recordings.approve', 'recordings.reject', 'recordings.delete'])
      for (const surface of ['mcp', 'web'] as const)
        expect(['not_found', 'forbidden']).toContain(
          await codeOf(call(agent, op, { recordingId: community.recording.id }, surface)),
        );
    expect(
      (await call(owner, 'recordings.get', { recordingId: community.recording.id })).status,
    ).toBe('proposed');

    // Delete after transcription: no audio, run or transcript rows and no stored objects remain.
    expect(await drainJobs()).toEqual(['youtube_import', 'transcribe']);
    const id = byHandle.recording.id;
    const prefix = `spaces/${space.id}/recordings/${id}/`;
    const stored = () => [...objects.keys()].filter((k) => k.startsWith(prefix));
    const rows = async () => ({
      audio: (await db.select().from(audioSegments).where(eq(audioSegments.sessionId, id))).length,
      runs: (await db.select().from(sttRuns).where(eq(sttRuns.sessionId, id))).length,
      turns: (await db.select().from(transcriptTurns).where(eq(transcriptTurns.sessionId, id)))
        .length,
    });
    expect(stored().length).toBeGreaterThanOrEqual(2); // audio and the run
    expect(await rows()).toMatchObject({ audio: 1, runs: 1 });
    expect((await rows()).turns).toBeGreaterThan(0);
    await call(owner, 'recordings.delete', { recordingId: id });
    await new Promise((r) => setTimeout(r, 20)); // afterCommit storage cleanup
    expect(stored()).toEqual([]);
    expect(await rows()).toEqual({ audio: 0, runs: 0, turns: 0 });
    expect(await codeOf(call(owner, 'recordings.get', { recordingId: id }))).toBe('not_found');
  });

  it('uploads a file: a person’s is transcribed, an agent’s waits for approval', async () => {
    const owner = await signUp('upload-owner@example.test');
    const space = await call(owner, 'spaces.create', { name: 'Lectures' });
    const up = await call(owner, 'recordings.createUpload', {
      spaceId: space.id,
      title: 'Lecture 1',
      fileName: 'lecture1.mp3',
      mimeType: 'audio/mpeg',
      sizeBytes: 3,
    });
    expect(up.upload.uploadUrl).toBeTruthy();
    const done = await call(owner, 'recordings.completeUpload', {
      recordingId: up.recording.id,
      durationSec: 8,
    });
    expect(done.jobId).toBeTruthy();
    expect(await drainJobs()).toEqual(['transcribe']);
    const play = await call(owner, 'recordings.playbackUrl', { recordingId: up.recording.id });
    expect(play.url).toContain(`spaces/${space.id}/recordings/${up.recording.id}/`);

    const agentUp = await call(asAgent(owner), 'recordings.createUpload', {
      spaceId: space.id,
      title: 'Lecture 2',
      fileName: 'lecture2.mp3',
      mimeType: 'audio/mpeg',
      sizeBytes: 3,
    });
    expect(agentUp.recording.status).toBe('proposed');
    const agentDone = await call(asAgent(owner), 'recordings.completeUpload', {
      recordingId: agentUp.recording.id,
    });
    expect(agentDone.jobId).toBeNull();
    expect(
      await codeOf(
        call(owner, 'recordings.createUpload', {
          spaceId: space.id,
          title: 'Notes',
          fileName: 'notes.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 3,
        }),
      ),
    ).toBe('bad_request');
  });
});

describe('stt callbacks', () => {
  it('serves the signed callback route outside the RPC surface', async () => {
    const app = createApp();
    const res = await app.request('/hooks/stt/job_unknown', {
      method: 'POST',
      body: JSON.stringify({ jobId: 'x', status: 'done' }),
      headers: { 'Content-Type': 'application/json' },
    });
    // Unsigned (and no such job): refused, before any sign-in check.
    expect(res.status).toBe(401);
  });
});
