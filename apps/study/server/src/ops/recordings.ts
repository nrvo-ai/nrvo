// Recordings: talks and lectures (YouTube videos, uploaded files) in a space, their transcripts
// (apps/stt through the transcripts module) and the trust rule for bringing them in. The transcript
// ops wrap the transcripts module's definitions with the recording as the source.

import {
  type Actor,
  badRequest,
  type Ctx,
  conflict,
  defineOp,
  forbidden,
  newId,
  registerChangeEntity,
  snapshot,
  unavailable,
} from '@nrvo/kernel-pg';
import {
  deletePrefix,
  finishUpload,
  PLAYBACK_URL_TTL_SEC,
  presignPlayback,
  presignUploadTarget,
  requireStorage,
} from '@nrvo/kernel-pg/storage';
import {
  extForMime,
  isYoutubeUrl,
  listPlaylist,
  type Playlist,
  STORED,
  type VideoInfo,
  videoInfo,
  watchUrl,
  YoutubeAuthError,
  type YoutubeChannel,
  youtubeCookiesForShow,
  youtubePlaylistId,
  youtubeVideoId,
} from '@nrvo/media';
import { audioSegments } from '@nrvo/media/schema';
import {
  transcriptEditOp,
  transcriptFindOp,
  transcriptForgetVoiceOp,
  transcriptGetOp,
  transcriptReviewOp,
  transcriptTextOp,
} from '@nrvo/transcripts/ops/definitions';
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { db } from '../db.ts';
import { env, sttConfigured } from '../env.ts';
import {
  activeJobs,
  audioKey,
  decideImport,
  deleteRecordingRows,
  enqueueTranscribe,
  type RecordingRow,
  requireYoutube,
  startRecording,
  transcriptStatuses,
} from '../recordings.ts';
import type {
  PlaylistImportResult,
  RecordingDetail,
  RecordingSummary,
} from '../recordingsContract.ts';
import { recordings } from '../schema.ts';
import { requireRecording, requireSpace } from '../scopes.ts';

// A recording's changes are an audit trail: undo would orphan its audio and transcript (delete it
// in the web app instead).
registerChangeEntity('recording', {
  table: recordings,
  revert: async () => {
    throw conflict(
      'Recording imports and decisions cannot be undone; a person deletes or rejects the recording in the web app.',
    );
  },
} as never);

const iso = (d: Date | null) => (d ? d.toISOString() : null);

async function summaries(dbx: Ctx['db'], rows: RecordingRow[]): Promise<RecordingSummary[]> {
  const ids = rows.map((r) => r.id);
  const statuses = await transcriptStatuses(dbx, ids);
  const busy = await activeJobs(dbx, ids);
  return rows.map((r) => {
    const job = busy.find((j) => j.sessionId === r.id);
    return {
      id: r.id,
      spaceId: r.spaceId,
      title: r.title,
      kind: r.kind,
      url: r.url,
      videoId: r.videoId,
      channel:
        r.channelId || r.channelHandle || r.channelName
          ? { id: r.channelId, handle: r.channelHandle, name: r.channelName }
          : null,
      durationSec: r.durationSec,
      publishedOn: r.publishedOn,
      status: r.status,
      trust: r.trust,
      note: r.note,
      keyTerms: r.keyTerms,
      proposedVia: r.proposedVia,
      transcriptStatus: statuses.get(r.id) ?? 'none',
      job: job ? { id: job.id, kind: job.kind, status: job.status, progress: job.progress } : null,
      createdAt: iso(r.createdAt)!,
    };
  });
}

const summary = async (dbx: Ctx['db'], r: RecordingRow) => (await summaries(dbx, [r]))[0]!;

const publishRecording = (ctx: Ctx, r: Pick<RecordingRow, 'id' | 'spaceId'>) => {
  ctx.publish(`scope:space:${r.spaceId}`, { type: 'invalidate', entity: 'recording', id: r.id });
};

const recordChange = (
  ctx: Ctx,
  r: RecordingRow,
  kind: 'create' | 'update' | 'delete',
  summaryText: string,
  before: RecordingRow | null,
) =>
  ctx.record({
    entity: 'recording',
    entityId: r.id,
    kind,
    summary: summaryText,
    showId: r.spaceId,
    sessionId: r.id,
    before: snapshot(before),
    after: kind === 'delete' ? null : snapshot(r),
  });

/** A Ctx for authorizing in `prepare`: reads only, outside the op's transaction. */
function prepareCtx(actor: Actor, tx: Ctx['db'], op: Ctx['op']): Ctx {
  return {
    actor,
    db: tx,
    op,
    groupId: '',
    record: () => Promise.reject(new Error('read-only')),
    recordMany: () => Promise.reject(new Error('read-only')),
    publish: () => {},
    afterCommit: () => {},
  };
}

const PROBE_TIMEOUT_MS = 20_000;
/** Playlist entries without a channel are probed this many at a time. */
const PROBE_CONCURRENCY = 4;
const PLAYLIST_TIMEOUT_MS = 60_000;
const MAX_PLAYLIST_VIDEOS = 200;

const TRUST_RULE =
  'Trust: what a person imports in the web app is approved at once. What you (an agent) import is approved — downloaded and transcribed — only when the video\'s YouTube channel is on the space\'s allowlist as a primary or reputable "youtube_channel" source (sources_list); otherwise it is created with status "proposed" (title, channel and length only: nothing is downloaded or transcribed) and waits for a person to approve it in the web app. You cannot approve recordings. Never cite a proposed recording: it has no transcript.';

const TIMES =
  'Times are seconds from the start of the recording, the same numbers a wiki citation uses: [label](@<recordingId>:<startSec>-<endSec>).';

defineOp({
  name: 'recordings.list',
  description: `The recordings (talks, lectures) of a space, newest first: id (rec_…, what transcripts and citations name), title, kind (youtube or file), url, channel {id, handle, name}, durationSec, publishedOn, status (proposed, approved, rejected), trust (the allowlist tier its channel matched), note, transcriptStatus (none, pending, partial, done, failed), and the download or transcription job running now. Read a transcript with recordings_transcript once transcriptStatus is "done".`,
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, { spaceId, status }) {
    await requireSpace(ctx, spaceId, 'read');
    const rows = await ctx.db
      .select()
      .from(recordings)
      .where(
        and(
          eq(recordings.spaceId, spaceId),
          status?.length ? inArray(recordings.status, status) : undefined,
        ),
      )
      .orderBy(desc(recordings.createdAt), desc(recordings.id));
    return summaries(ctx.db, rows);
  },
});

defineOp({
  name: 'recordings.get',
  description:
    'One recording (recordingId from recordings_list) as in recordings_list, plus its audio files (audio: [{id, status: uploading|ready|transcribing|transcribed|failed, durationSec, mimeType, error}]).',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, { recordingId }): Promise<RecordingDetail> {
    const { recording } = await requireRecording(ctx, recordingId, 'read');
    const audio = await ctx.db
      .select()
      .from(audioSegments)
      .where(eq(audioSegments.sessionId, recording.id))
      .orderBy(audioSegments.ordinal);
    return {
      ...(await summary(ctx.db, recording)),
      audio: audio.map((a) => ({
        id: a.id,
        status: a.status,
        durationSec: a.durationSec,
        mimeType: a.mimeType,
        error: a.error,
      })),
    };
  },
});

/** A video's metadata for an import; a sign-in YouTube demands fails the import. */
async function probe(url: string, spaceId: string): Promise<VideoInfo | null> {
  try {
    return await videoInfo(
      env.ytDlpPath,
      url,
      PROBE_TIMEOUT_MS,
      await youtubeCookiesForShow(spaceId),
    );
  } catch (e) {
    if (e instanceof YoutubeAuthError) throw badRequest(`${e.message} Nothing was imported.`);
    console.warn(`video info of ${url}: ${(e as Error).message}`);
    return null;
  }
}

/** A channel the trust rule can match: its id or handle is known. */
const knownChannel = (c: YoutubeChannel | null | undefined): c is YoutubeChannel =>
  Boolean(c?.channelId || c?.channelHandle);

/**
 * Each available playlist entry's own channel. A flat listing may leave it out; those videos are
 * probed one by one (as recordings_importYoutube does). The playlist owner's channel is never
 * used: a playlist on an allowlisted channel can hold anyone's videos.
 */
async function entryChannels(playlist: Playlist, spaceId: string): Promise<Playlist> {
  const todo = playlist.entries.filter((e) => e.available && !knownChannel(e.channel));
  if (!todo.length) return playlist;
  const cookies = await youtubeCookiesForShow(spaceId);
  const found = new Map<string, YoutubeChannel>();
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const e = todo[next++]!;
      try {
        const info = await videoInfo(env.ytDlpPath, watchUrl(e.videoId), PROBE_TIMEOUT_MS, cookies);
        if (knownChannel(info)) found.set(e.videoId, info);
      } catch (err) {
        console.warn(`video info of ${e.videoId}: ${(err as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, todo.length) }, worker));
  return {
    ...playlist,
    entries: playlist.entries.map((e) => {
      const c = found.get(e.videoId);
      return c
        ? {
            ...e,
            channel: {
              channelId: c.channelId,
              channelHandle: c.channelHandle,
              channelName: c.channelName,
            },
          }
        : e;
    }),
  };
}

defineOp({
  name: 'recordings.importYoutube',
  description: `Import one YouTube video (a talk or lecture) into a space as a recording: the worker downloads its audio and transcribes it with the space's speech-to-text service (fast quality by default; quality "accurate" is slower and better on jargon). Before anything is queued the server reads the video's title, length and channel (a few seconds, no download). keyTerms (names and jargon said in the talk) help the transcriber. Returns {recording, jobId}: wait for the transcript with jobs_list (recordingId, kinds ["youtube_import","transcribe"], status ["queued","running"]) until it is empty, then check recordings_get transcriptStatus. A video already in the space fails with conflict (naming its recording). Playlist URLs are refused: use recordings_importPlaylist. ${TRUST_RULE} If YouTube demands a sign-in, the call fails with bad_request and imports nothing.`,
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async prepare(actor, { spaceId, url }) {
    if (!isYoutubeUrl(url))
      throw badRequest('That is not a YouTube URL (youtube.com or youtu.be).');
    const videoId = youtubeVideoId(url);
    if (!videoId)
      throw badRequest(
        youtubePlaylistId(url)
          ? 'That is a playlist URL. Use recordings_importPlaylist.'
          : 'That YouTube URL names no video.',
      );
    await db.transaction((tx) =>
      requireSpace(prepareCtx(actor, tx, 'recordings.importYoutube'), spaceId, 'write'),
    );
    requireYoutube();
    return { videoId, info: await probe(watchUrl(videoId), spaceId) };
  },
  async run(ctx, { spaceId, title, keyTerms, transcribe, quality }, { videoId, info }) {
    await requireSpace(ctx, spaceId, 'write');
    await ctx.db.execute(sql`select pg_advisory_xact_lock(hashtext(${`recordings:${spaceId}`}))`);
    const [dup] = await ctx.db
      .select({ id: recordings.id })
      .from(recordings)
      .where(and(eq(recordings.spaceId, spaceId), eq(recordings.videoId, videoId)));
    if (dup) throw conflict(`This video is already in the space as recording ${dup.id}.`);
    const decision = await decideImport(ctx, spaceId, info);
    const [row] = await ctx.db
      .insert(recordings)
      .values({
        id: newId('rec'),
        spaceId,
        title: title ?? info?.title ?? `YouTube ${videoId}`,
        kind: 'youtube',
        url: watchUrl(videoId),
        videoId,
        channelId: info?.channelId ?? null,
        channelHandle: info?.channelHandle ?? null,
        channelName: info?.channelName ?? null,
        durationSec: info?.durationSec ?? null,
        publishedOn: info?.uploadDate ?? null,
        status: decision.status,
        trust: decision.trust,
        note: decision.note,
        keyTerms: [...new Set(keyTerms ?? [])],
        proposedBy: ctx.actor.user.id,
        proposedVia: ctx.actor.via,
        ...(decision.status === 'approved'
          ? { decidedBy: ctx.actor.user.id, decidedAt: new Date() }
          : {}),
      })
      .returning();
    const rec = row!;
    await recordChange(
      ctx,
      rec,
      'create',
      `${decision.status === 'approved' ? 'Imported' : 'Proposed'} "${rec.title}"`,
      null,
    );
    const jobId = await startRecording(ctx.db, rec, ctx.actor.user.id, { transcribe, quality });
    publishRecording(ctx, rec);
    return { recording: await summary(ctx.db, rec), jobId };
  },
});

defineOp({
  name: 'recordings.importPlaylist',
  description: `Import a YouTube playlist (url with list=) into a space: one recording per video, each downloaded and transcribed in the background as recordings_importYoutube does. Videos already in the space and private or deleted videos are skipped, so calling it again later imports only new ones. Up to ${MAX_PLAYLIST_VIDEOS} videos. Call it first with dryRun: true (nothing is written): it returns the same lists, with each video's status ("approved" or "proposed") under the trust rule, so you can see what would be imported. keyTerms: per-video key terms as {videoId: [terms]} (videoId as in the dryRun list). Returns {playlistTitle, dryRun, created [{recordingId, videoId, title, durationSec, status, note, jobId}], skipped [{videoId, title, reason: already_imported|unavailable, recordingId}]}; wait with jobs_list (kinds ["youtube_import","transcribe"]). Each video is judged by its own channel (read from YouTube for each video the playlist listing does not name it for), never by the playlist owner's: a video whose channel cannot be read is "proposed". ${TRUST_RULE}`,
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async prepare(actor, { spaceId, url }): Promise<Playlist> {
    await db.transaction((tx) =>
      requireSpace(prepareCtx(actor, tx, 'recordings.importPlaylist'), spaceId, 'write'),
    );
    requireYoutube();
    const listId = youtubePlaylistId(url);
    if (!listId)
      throw badRequest(
        'That is not a YouTube playlist URL (it needs list=). Use recordings_importYoutube for one video.',
      );
    let playlist: Playlist;
    try {
      playlist = await listPlaylist(
        env.ytDlpPath,
        `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`,
        {
          maxEntries: MAX_PLAYLIST_VIDEOS + 1,
          timeoutMs: PLAYLIST_TIMEOUT_MS,
          cookies: await youtubeCookiesForShow(spaceId),
        },
      );
    } catch (e) {
      if (e instanceof YoutubeAuthError) throw badRequest(`${e.message} Nothing was imported.`);
      throw unavailable(
        'Could not read the playlist. Check that it exists and is public or unlisted, then retry.',
      );
    }
    if (playlist.entries.length > MAX_PLAYLIST_VIDEOS)
      throw badRequest(`The playlist has more than ${MAX_PLAYLIST_VIDEOS} videos.`);
    if (!playlist.entries.length) throw badRequest('The playlist is empty or not public.');
    return entryChannels(playlist, spaceId);
  },
  async run(
    ctx,
    { spaceId, dryRun, keyTerms, transcribe, quality },
    playlist,
  ): Promise<PlaylistImportResult> {
    const listed = new Set(playlist.entries.map((e) => e.videoId));
    const stray = Object.keys(keyTerms ?? {}).filter((v) => !listed.has(v));
    if (stray.length)
      throw badRequest(
        `keyTerms names videos that are not in the playlist: ${stray.slice(0, 10).join(', ')}. Use the videoId values of a dryRun.`,
      );
    await requireSpace(ctx, spaceId, 'write');
    await ctx.db.execute(sql`select pg_advisory_xact_lock(hashtext(${`recordings:${spaceId}`}))`);
    const known = new Map(
      (
        await ctx.db
          .select({ id: recordings.id, videoId: recordings.videoId })
          .from(recordings)
          .where(and(eq(recordings.spaceId, spaceId), isNotNull(recordings.videoId)))
      ).map((r) => [r.videoId!, r.id]),
    );
    const out: PlaylistImportResult = {
      playlistTitle: playlist.title,
      dryRun,
      created: [],
      skipped: [],
    };
    const seen = new Set<string>();
    const base = Date.now();
    for (const e of playlist.entries) {
      if (seen.has(e.videoId)) continue;
      seen.add(e.videoId);
      const existing = known.get(e.videoId);
      if (existing || !e.available) {
        out.skipped.push({
          videoId: e.videoId,
          title: e.title,
          reason: existing ? 'already_imported' : 'unavailable',
          recordingId: existing ?? null,
        });
        continue;
      }
      // Only the video's own channel counts (entryChannels probed the ones the listing left out).
      const channel = knownChannel(e.channel) ? e.channel : null;
      const decision = await decideImport(ctx, spaceId, channel);
      const item: PlaylistImportResult['created'][number] = {
        recordingId: null,
        videoId: e.videoId,
        title: e.title,
        durationSec: e.durationSec,
        status: decision.status,
        note: decision.note,
        jobId: null,
      };
      out.created.push(item);
      if (dryRun) continue;
      const [row] = await ctx.db
        .insert(recordings)
        .values({
          id: newId('rec'),
          spaceId,
          title: e.title,
          kind: 'youtube',
          url: watchUrl(e.videoId),
          videoId: e.videoId,
          channelId: channel?.channelId ?? null,
          channelHandle: channel?.channelHandle ?? null,
          channelName: channel?.channelName ?? null,
          durationSec: e.durationSec,
          status: decision.status,
          trust: decision.trust,
          note: decision.note,
          keyTerms: [...new Set(keyTerms?.[e.videoId] ?? [])],
          proposedBy: ctx.actor.user.id,
          proposedVia: ctx.actor.via,
          ...(decision.status === 'approved'
            ? { decidedBy: ctx.actor.user.id, decidedAt: new Date() }
            : {}),
        })
        .returning();
      const rec = row!;
      item.recordingId = rec.id;
      await recordChange(
        ctx,
        rec,
        'create',
        `${decision.status === 'approved' ? 'Imported' : 'Proposed'} "${rec.title}" (playlist)`,
        null,
      );
      // Staggered so the queue keeps playlist order.
      item.jobId = await startRecording(ctx.db, rec, ctx.actor.user.id, {
        transcribe,
        quality,
        at: new Date(base + out.created.length),
      });
    }
    if (!dryRun && out.created.length)
      ctx.publish(`scope:space:${spaceId}`, { type: 'invalidate', entity: 'recording' });
    return out;
  },
});

defineOp({
  name: 'recordings.createUpload',
  description:
    'Start uploading an audio or video file (a lecture recording) as a new recording of a space. Returns {recording, audioId, upload}: upload is {uploadUrl, headers, expiresAt} (PUT the whole file to uploadUrl with exactly those headers) or, over 32 MiB, {parts: [{partNumber, offset, sizeBytes, url}], expiresAt} (PUT each byte range to its url). Then call recordings_completeUpload. mimeType must be audio/* or video/*; sizeBytes is the exact file size. A person\'s upload is approved; an agent\'s upload is "proposed" (stored but not transcribed until a person approves it in the web app), since a file is not from an allowlisted channel.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, { spaceId, title, fileName, mimeType, sizeBytes, publishedOn, keyTerms }) {
    requireStorage();
    const base = mimeType.split(';')[0]!.trim().toLowerCase();
    if (!base.startsWith('audio/') && !base.startsWith('video/'))
      throw badRequest('Only audio or video files can be uploaded.');
    await requireSpace(ctx, spaceId, 'write');
    const agent = ctx.actor.via === 'mcp';
    const [row] = await ctx.db
      .insert(recordings)
      .values({
        id: newId('rec'),
        spaceId,
        title,
        kind: 'file',
        publishedOn: publishedOn ?? null,
        status: agent ? 'proposed' : 'approved',
        note: agent ? 'An uploaded file: a person approves it.' : null,
        keyTerms: [...new Set(keyTerms ?? [])],
        proposedBy: ctx.actor.user.id,
        proposedVia: ctx.actor.via,
        ...(agent ? {} : { decidedBy: ctx.actor.user.id, decidedAt: new Date() }),
      })
      .returning();
    const rec = row!;
    const audioId = newId('aud');
    const objectKey = audioKey(spaceId, rec.id, audioId, extForMime(mimeType, fileName));
    await ctx.db.insert(audioSegments).values({
      id: audioId,
      sessionId: rec.id,
      ordinal: 1,
      startSec: 0,
      mimeType,
      origin: 'file',
      fileName,
      objectKey,
      sizeBytes,
      status: 'uploading',
      createdBy: ctx.actor.user.id,
    });
    await recordChange(ctx, rec, 'create', `Uploading "${rec.title}"`, null);
    const upload = await presignUploadTarget(objectKey, mimeType, sizeBytes);
    publishRecording(ctx, rec);
    return { recording: await summary(ctx.db, rec), audioId, upload };
  },
});

defineOp({
  name: 'recordings.completeUpload',
  description:
    'Finish an upload started with recordings_createUpload once its PUT (or every part PUT) succeeded. Marks the audio ready and, for an approved recording, queues its transcription (transcribe: false skips it; quality as in recordings_importYoutube). durationSec: the length in seconds when known. Fails with conflict when the bytes (or some parts) have not arrived yet. Returns {recording, jobId}.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, { recordingId, durationSec, transcribe, quality }) {
    requireStorage();
    const { recording } = await requireRecording(ctx, recordingId, 'write');
    const [audio] = await ctx.db
      .select()
      .from(audioSegments)
      .where(eq(audioSegments.sessionId, recording.id))
      .orderBy(audioSegments.ordinal)
      .limit(1);
    if (!audio) throw badRequest('This recording has no upload (YouTube recordings download).');
    if (audio.status !== 'uploading')
      return { recording: await summary(ctx.db, recording), jobId: null };
    const stored = await finishUpload(audio.objectKey, audio.sizeBytes);
    if (stored && 'missing' in stored)
      throw conflict(
        `${stored.missing.length} part(s) have not arrived: PUT parts ${stored.missing.slice(0, 20).join(', ')}, then complete again.`,
      );
    if (!stored || stored.size === 0)
      throw conflict('The upload has not arrived in storage yet. PUT the file first.');
    await ctx.db
      .update(audioSegments)
      .set({
        status: 'ready',
        sizeBytes: stored.size,
        ...(durationSec !== undefined ? { durationSec } : {}),
      })
      .where(eq(audioSegments.id, audio.id));
    if (durationSec !== undefined && recording.durationSec === null)
      await ctx.db.update(recordings).set({ durationSec }).where(eq(recordings.id, recording.id));
    const jobId =
      transcribe && recording.status === 'approved' && sttConfigured
        ? await enqueueTranscribe(ctx.db, recording, audio.id, ctx.actor.user.id, { quality })
        : null;
    publishRecording(ctx, recording);
    const [fresh] = await ctx.db.select().from(recordings).where(eq(recordings.id, recording.id));
    return { recording: await summary(ctx.db, fresh!), jobId };
  },
});

defineOp({
  name: 'recordings.playbackUrl',
  description:
    "A temporary URL to play a recording's audio (the web app's player); null while it has none.",
  kind: 'read',
  surfaces: ['web'],
  async run(ctx, { recordingId }) {
    requireStorage();
    const { recording } = await requireRecording(ctx, recordingId, 'read');
    const [audio] = await ctx.db
      .select()
      .from(audioSegments)
      .where(
        and(eq(audioSegments.sessionId, recording.id), inArray(audioSegments.status, [...STORED])),
      )
      .orderBy(audioSegments.ordinal)
      .limit(1);
    if (!audio) return null;
    return {
      url: await presignPlayback(audio.objectKey),
      mimeType: audio.mimeType,
      expiresAt: new Date(Date.now() + PLAYBACK_URL_TTL_SEC * 1000).toISOString(),
    };
  },
});

defineOp({
  name: 'recordings.retranscribe',
  description:
    'Transcribe an approved recording again with the speech-to-text service (apps/stt), e.g. with quality "accurate" or new keyTerms (one-off for this run; default the recording\'s). Your transcript edits are kept: they are re-applied wherever their words still match, and the rest show up in recordings_reviewTranscript kind "conflicts". Fails with conflict while a download or transcription of it is queued or running. Returns {recordingId, jobId}; wait with jobs_list.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, { recordingId, quality, keyTerms }) {
    if (!sttConfigured)
      throw unavailable('Transcription is not configured on this server (STT_URL and storage).');
    const { recording } = await requireRecording(ctx, recordingId, 'write');
    if (recording.status !== 'approved')
      throw badRequest('Only approved recordings are transcribed; a person approves it first.');
    if ((await activeJobs(ctx.db, [recording.id])).length)
      throw conflict('A download or transcription of this recording is queued or running.');
    const [audio] = await ctx.db
      .select()
      .from(audioSegments)
      .where(
        and(eq(audioSegments.sessionId, recording.id), inArray(audioSegments.status, [...STORED])),
      )
      .orderBy(audioSegments.ordinal)
      .limit(1);
    if (!audio) throw badRequest('This recording has no audio yet.');
    const jobId = await enqueueTranscribe(ctx.db, recording, audio.id, ctx.actor.user.id, {
      quality,
      keyTerms,
    });
    publishRecording(ctx, recording);
    return { recordingId: recording.id, jobId };
  },
});

defineOp({
  name: 'recordings.approve',
  description:
    "Approve a proposed (or rejected) recording: a person's trust decision, web only. Starts its download and transcription.",
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, { recordingId, transcribe, quality }) {
    if (ctx.actor.via === 'mcp') throw forbidden('A person approves recordings in the web app.');
    const { recording } = await requireRecording(ctx, recordingId, 'manage');
    if (recording.status === 'approved') throw conflict('This recording is already approved.');
    const [row] = await ctx.db
      .update(recordings)
      .set({ status: 'approved', decidedBy: ctx.actor.user.id, decidedAt: new Date() })
      .where(eq(recordings.id, recording.id))
      .returning();
    await recordChange(ctx, row!, 'update', `Approved "${row!.title}"`, recording);
    const jobId = await startRecording(ctx.db, row!, ctx.actor.user.id, { transcribe, quality });
    publishRecording(ctx, row!);
    return { recording: await summary(ctx.db, row!), jobId };
  },
});

defineOp({
  name: 'recordings.reject',
  description:
    "Reject a proposed (or approved) recording (a person's decision, web only): it is never downloaded or transcribed again. Fails with conflict when it is already rejected, or while a download or transcription of it is queued or running (wait for it, then reject), as recordings_delete does; an existing transcript is kept.",
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, { recordingId, note }) {
    if (ctx.actor.via === 'mcp') throw forbidden('A person rejects recordings in the web app.');
    const { recording } = await requireRecording(ctx, recordingId, 'manage');
    if (recording.status === 'rejected') throw conflict('This recording is already rejected.');
    if ((await activeJobs(ctx.db, [recording.id])).length)
      throw conflict('A download or transcription is queued or running; wait for it, then reject.');
    const [row] = await ctx.db
      .update(recordings)
      .set({
        status: 'rejected',
        decidedBy: ctx.actor.user.id,
        decidedAt: new Date(),
        ...(note ? { note } : {}),
      })
      .where(eq(recordings.id, recording.id))
      .returning();
    await recordChange(ctx, row!, 'update', `Rejected "${row!.title}"`, recording);
    publishRecording(ctx, row!);
    return { recording: await summary(ctx.db, row!) };
  },
});

defineOp({
  name: 'recordings.delete',
  description:
    'Delete a recording with its audio and transcript (web only, space managers). Wiki citations of it stay in the pages and lint as unknown.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, { recordingId }) {
    if (ctx.actor.via === 'mcp') throw forbidden('Recordings are deleted in the web app.');
    const { recording } = await requireRecording(ctx, recordingId, 'manage');
    if ((await activeJobs(ctx.db, [recording.id])).length)
      throw conflict('A download or transcription is running; wait for it, then delete.');
    const prefix = await deleteRecordingRows(ctx.db, recording);
    await recordChange(ctx, recording, 'delete', `Deleted "${recording.title}"`, recording);
    ctx.afterCommit(async () => {
      await deletePrefix(prefix);
    });
    publishRecording(ctx, recording);
    return { deleted: true };
  },
});

// ── Transcripts: the transcripts module's ops, with the recording as the source ─────────────

/**
 * A module op description in Study's words: tool names, and recordings for sessions in prose.
 * Text in backticks (output shapes) keeps the module's field names; `phrases` rewrite the
 * sentences about AutoLogger's show- and team-wide forms first.
 */
function studyWords(text: string, phrases: [string, string][] = []): string {
  let t = text
    .replaceAll('transcript_text', 'recordings_transcript')
    .replaceAll('transcript.text', 'recordings_transcript')
    .replaceAll('transcript_edit', 'recordings_editTranscript')
    .replaceAll('transcript.edit', 'recordings_editTranscript')
    .replaceAll('transcript_review', 'recordings_reviewTranscript')
    .replaceAll('transcript_forgetVoice', 'recordings_forgetVoice')
    .replaceAll('a host of the show agrees for a guest', 'someone of the team agrees for a guest')
    .replaceAll('may edit a session of the team', 'may edit a recording of the team')
    .replaceAll('transcript_find', 'recordings_findInTranscript')
    .replaceAll('transcript.find', 'recordings_findInTranscript')
    .replaceAll('media_retranscribe', 'recordings_retranscribe')
    .replaceAll('sessions.get', 'recordings_get')
    .replaceAll(
      'all entries of one call share a groupId, so changes_revertGroup undoes the call (the Agents tab shows it as one row with "Undo all")',
      'undo one with changes_revert',
    );
  for (const [a, b] of phrases) t = t.replaceAll(a, b);
  return t
    .split('`')
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/\bsessionId\b/g, 'recordingId')
            .replace(/\bsessions\b/g, 'recordings')
            .replace(/\bsession\b/g, 'recording')
            .replace(/\bshows\b/g, 'spaces')
            .replace(/\bshow\b/g, 'space'),
    )
    .join('`');
}

defineOp({
  name: 'recordings.transcript',
  description:
    `A recording's transcript as text, for reading and citing (recordingId from recordings_list). ${TIMES} ` +
    'Default `format: "lines"`: one speaker turn per line, `[HH:MM:SS @123.4s] Speaker: text`. `format: "compact"` is much shorter (use it for long talks): one paragraph per speaker, `@123.4 Speaker: text …`, with an inline `[@183.4]` stamp every `stampEverySec` (default 60); `stampEverySec: 0` stamps every sentence — read that way when you need exact times for citations. `ends: true` prints each turn\'s end too (`@183.4–191.2`), so a citation can end where a sentence does. Every @seconds value is also a place for recordings_editTranscript (`at: "@183.4"`). `markBelow: 0.6` marks words the transcriber was unsure of as ⟨word?⟩. ' +
    'Paging: fromSec/toSec select the turns that START in [fromSec, toSec); a page stops before `maxChars` (default 40000) and `nextFromSec` says where to read on (null: the range was read in full). `ranges: [{fromSec, toSec}, …]` (up to 20, each ≤ 1800 s) reads several stretches in one call, widened by `contextSec` — use it to check every range you are about to cite. ' +
    'Returns `{ text, segments, chars, nextFromSec, totalSegments, durationSec, transcriptStatus, afterToSec?, rangesRead? }`; over MCP the text comes first. An empty page says why: "(no transcript yet: …)" while it is being transcribed (wait with jobs_list), "(no transcript: transcription failed …)" when it failed.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  run: (ctx, { recordingId, ...rest }) =>
    transcriptTextOp.run(ctx, { ...rest, sessionId: recordingId }),
});

defineOp({
  name: 'recordings.transcriptTurns',
  description:
    "A recording's speaker turns with word timings (the web app's transcript view). Agents read recordings_transcript.",
  kind: 'read',
  surfaces: ['web'],
  run: (ctx, { recordingId, ...rest }) =>
    transcriptGetOp.run(ctx, { ...rest, sessionId: recordingId }),
});

defineOp({
  name: 'recordings.findInTranscript',
  description: studyWords(transcriptFindOp.description, [
    [
      'in one session (sessionId) — or across a show (showId) or team (teamId), see below —',
      'in one recording (recordingId) — or in every recording of a space (spaceId), see below —',
    ],
    [
      'showId (from shows_list) or teamId (every show of the team you can read) instead of sessionId returns',
      'spaceId instead of recordingId returns',
    ],
    [
      'with a match, most matches first',
      'with a match (in results `sessionId` is the recording id and `show` its space), most matches first',
    ],
    ['over a show or team', 'over a space'],
    ['A search over a show or team', 'A search over a space'],
    ['across a team in one call', 'across a space in one call'],
  ]),
  kind: 'read',
  surfaces: ['web', 'mcp'],
  run: (ctx, { recordingId, spaceId, ...rest }) => {
    if (!recordingId && (rest.refsOnly || rest.context))
      throw badRequest('refsOnly and context need recordingId.');
    return transcriptFindOp.run(ctx, {
      ...rest,
      ...(recordingId ? { sessionId: recordingId } : { showId: spaceId }),
    });
  },
});

defineOp({
  name: 'recordings.editTranscript',
  description: studyWords(transcriptEditOp.description),
  kind: 'write',
  surfaces: ['web', 'mcp'],
  run: (ctx, { recordingId, ...rest }) =>
    transcriptEditOp.run(ctx, { ...rest, sessionId: recordingId }),
});

defineOp({
  name: 'recordings.forgetVoice',
  description: studyWords(
    transcriptForgetVoiceOp.description.replace(
      '`sessionId`: any session of the team (it names the team)',
      '`recordingId`: any recording of the team (it names the team)',
    ),
  ),
  kind: 'write',
  surfaces: ['web', 'mcp'],
  run: (ctx, { recordingId, ...rest }) =>
    transcriptForgetVoiceOp.run(ctx, { ...rest, sessionId: recordingId }),
});

defineOp({
  name: 'recordings.reviewTranscript',
  description: studyWords(transcriptReviewOp.description),
  kind: 'read',
  surfaces: ['web', 'mcp'],
  run: (ctx, { recordingId, ...rest }) =>
    transcriptReviewOp.run(ctx, { ...rest, sessionId: recordingId }),
});
