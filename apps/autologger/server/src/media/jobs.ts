// Background job queue on the `jobs` table. Ops enqueue inside their transaction; the worker
// (src/worker) claims with FOR UPDATE SKIP LOCKED. A NOTIFY on JOBS_CHANNEL wakes the worker as
// soon as the enqueuing transaction commits.

import { newId } from '@nrvo/kernel-pg';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { type DbOrTx, schema } from '../db/client.ts';
import { env } from '../env.ts';
import { JOB_KINDS } from '../kernel.ts';

export { jobTopic, toJob } from './jobMessages.ts';

export const JOBS_CHANNEL = 'autologger_jobs';

import type { Job } from '@autologger/contract';
import type { JobRow } from '@nrvo/kernel-pg';

export type { JobRow };

export type JobSpec =
  | {
      kind: 'transcribe';
      sessionId: string;
      actorId: string | null;
      /** engine/quality/style: one-off settings (media.retranscribe, the nightly re-run). */
      payload: {
        segmentId: string;
        keyTerms?: string[];
        engine?: 'deepgram' | 'stt';
        quality?: 'fast' | 'accurate';
        style?: 'verbatim' | 'clean';
        rerun?: boolean;
      };
    }
  | {
      kind: 'youtube_import';
      sessionId: string;
      actorId: string | null;
      /** durationSec: the video's length, read at import (absent when unknown); estimates only. */
      payload: { url: string; durationSec?: number };
    }
  | {
      /**
       * Fetch a session's YouTube comments (media/comments.ts); replaces its stored ones. One
       * runs at a time per team (claimJob), since every request uses the team's sign-in.
       */
      kind: 'youtube_comments';
      sessionId: string;
      actorId: string | null;
      payload: { url: string; maxComments: number; force?: boolean };
    }
  | {
      /**
       * Embed a session's transcript windows and comments, and match comments without a
       * timestamp to the transcript (worker/embed.ts). Needs EMBED_URL. `sweep`: queued by the
       * worker's stale check (a re-embed after edits or a header change), claimed after every
       * other job but waveforms, so new transcripts and user requests embed first.
       */
      kind: 'embed';
      sessionId: string;
      actorId: string | null;
      payload: { sweep?: true };
    }
  | {
      /** Waveform peaks of one audio segment (media/waveform.ts). */
      kind: 'waveform';
      sessionId: string;
      actorId: string | null;
      payload: { segmentId: string };
    }
  | {
      /** Build one video compilation (worker/handlers.ts); show-level, so no session. */
      kind: 'compile';
      sessionId: null;
      /** The compilation's show: jobs.list with showId lists the job (jobs.show_id). */
      showId: string;
      actorId: string | null;
      payload: { compilationId: string };
    };

/**
 * Queue a job. Pass `after` for follow-up work (an import's transcription): the new job takes
 * the parent's place in the queue (run_after = parent's created_at) instead of going to the back,
 * so it runs before anything queued after the parent — a playlist import's first transcript
 * doesn't wait behind every other download. `at` sets created_at and run_after explicitly: jobs
 * inserted in one transaction otherwise share now(), so give a batch distinct, increasing times
 * so the worker claims them in order.
 */
export async function enqueueJob(
  tx: DbOrTx,
  spec: JobSpec,
  opts: { after?: JobRow; at?: Date } = {},
): Promise<JobRow> {
  const [row] = await tx
    .insert(schema.jobs)
    .values({
      id: newId('job'),
      kind: spec.kind,
      sessionId: spec.sessionId,
      ...('showId' in spec ? { showId: spec.showId } : {}),
      payload: spec.payload,
      actorId: spec.actorId,
      progress: 'Queued',
      ...(opts.at ? { createdAt: opts.at, runAfter: opts.at } : {}),
      // Read in SQL: a JS Date would truncate created_at's microseconds.
      ...(opts.after
        ? { runAfter: sql`(select created_at from jobs where id = ${opts.after.id})` }
        : {}),
    })
    .returning();
  // Delivered on commit; harmless when the worker isn't listening.
  await tx.execute(sql`select pg_notify(${JOBS_CHANNEL}, ${row!.id})`);
  return row!;
}

/**
 * Queue a comment fetch for a session, or return the one already queued or running there (the
 * partial unique index jobs_one_active_comment_fetch makes that atomic across concurrent calls).
 * `created` is false when an existing job was returned.
 */
export async function enqueueCommentsJob(
  tx: DbOrTx,
  spec: Extract<JobSpec, { kind: 'youtube_comments' }>,
  opts: { at?: Date } = {},
): Promise<{ job: JobRow; created: boolean }> {
  const [row] = await tx
    .insert(schema.jobs)
    .values({
      id: newId('job'),
      kind: spec.kind,
      sessionId: spec.sessionId,
      payload: spec.payload,
      actorId: spec.actorId,
      progress: 'Queued',
      ...(opts.at ? { createdAt: opts.at, runAfter: opts.at } : {}),
    })
    .onConflictDoNothing()
    .returning();
  if (row) {
    await tx.execute(sql`select pg_notify(${JOBS_CHANNEL}, ${row.id})`);
    return { job: row, created: true };
  }
  const [existing] = await tx
    .select()
    .from(schema.jobs)
    .where(
      and(
        sql`${schema.jobs.sessionId} = ${spec.sessionId}`,
        sql`${schema.jobs.kind} = 'youtube_comments'`,
        inArray(schema.jobs.status, ['queued', 'running']),
      ),
    );
  if (!existing)
    throw new Error('A comment fetch was queued and finished at the same moment; retry.');
  return { job: existing, created: false };
}

/**
 * Queue an embed job for a session unless one is already queued there (a running one may have
 * read the transcript before the latest edit, so it does not count). Returns the new job, or
 * null when one was already waiting. `sweep` (the worker's stale check) queues it at low
 * priority; any other caller lifts a waiting sweep job to normal priority.
 */
export async function enqueueEmbedJob(
  tx: DbOrTx,
  sessionId: string,
  actorId: string | null,
  opts: { sweep?: boolean } = {},
): Promise<JobRow | null> {
  const [waiting] = await tx
    .select({ id: schema.jobs.id, payload: schema.jobs.payload })
    .from(schema.jobs)
    .where(
      and(
        sql`${schema.jobs.sessionId} = ${sessionId}`,
        sql`${schema.jobs.kind} = 'embed'`,
        sql`${schema.jobs.status} = 'queued'`,
      ),
    );
  if (waiting) {
    if (!opts.sweep && (waiting.payload as { sweep?: true }).sweep)
      await tx
        .update(schema.jobs)
        .set({ payload: {}, updatedAt: new Date() })
        .where(eq(schema.jobs.id, waiting.id));
    return null;
  }
  return enqueueJob(tx, {
    kind: 'embed',
    sessionId,
    actorId,
    payload: opts.sweep ? { sweep: true } : {},
  });
}

const { jobs } = schema;

/**
 * SQL: the work size of job `alias` in seconds (null when unknown): a transcription's audio
 * segment length, a compile's compilation length (the sum of its clips until built).
 */
const jobSize = (alias: string) => {
  const j = sql.raw(alias);
  return sql`case ${j}.kind
    when 'transcribe' then
      (select s.duration_sec from audio_segments s where s.id = ${j}.payload->>'segmentId')
    when 'compile' then
      (select c.duration_sec from compilations c where c.id = ${j}.payload->>'compilationId')
    end`;
};

/** Finished jobs per kind that the duration estimate looks at. */
const ESTIMATE_SAMPLE = 20;

/** Workers bump their `workers` row this often… */
export const WORKER_HEARTBEAT_SEC = 15;
/** …and count as gone (for estimates) when not seen for this long. */
export const WORKER_STALE_SEC = 45;
/** Upper bound on the job slots the estimate believes in, whatever the rows say. */
export const MAX_WORKER_SLOTS = 256;

/**
 * Fill `queuePosition` and `etaSec` on the unfinished jobs of a list (jobs.list, sessions.get).
 *
 * queuePosition: how many runnable queued jobs (any show) the worker claims first, 0 = next.
 * Mirrors claimJob's order (waveform jobs last, run_after, transcriptions first, created_at, id);
 * `kind <> 'transcribe'` is false for transcriptions, so they sort first. Jobs waiting out a retry backoff (run_after in
 * the future) get no position.
 *
 * etaSec, a rough estimate: a job's own duration is the median of the last ESTIMATE_SAMPLE
 * finished jobs of its kind, or, for kinds with a work size (jobSize: a transcription's audio
 * length, a compile's total clip seconds), the median seconds per size unit times its size, when
 * both are known. Running: own duration minus time since startedAt (at
 * least 0). Queued with a position: when a slot is expected to free up for it, plus its own
 * duration. Slots: the summed concurrency of live workers (heartbeat within WORKER_STALE_SEC;
 * WORKER_CONCURRENCY when none is live; at most MAX_WORKER_SLOTS), busy until each running job's
 * estimated end; each job ahead takes the earliest free slot for the median duration of any kind.
 * At most two queries per call, whatever the list length.
 *
 * `untilTranscript` (sessions.get): a youtube_import's etaSec also covers the transcription it
 * queues when the download finishes (median seconds per audio second × the video length from its
 * payload), so it answers "when is the transcript ready". Without a known length it covers the
 * download only.
 */
export async function withJobEstimates<T extends Job>(
  tx: DbOrTx,
  list: T[],
  opts: { untilTranscript?: boolean } = {},
): Promise<T[]> {
  const queued = list.filter((j) => j.status === 'queued').map((j) => j.id);
  const unfinished = list.filter((j) => j.status === 'queued' || j.status === 'running');
  if (!unfinished.length) return list;

  const ahead = new Map<string, number>();
  if (queued.length) {
    const rows = await tx
      .select({
        id: jobs.id,
        ahead: sql<number>`(select count(*)::int from jobs a
          where a.status = 'queued' and a.run_after <= now()
            and (a.kind = 'waveform', a.run_after, a.kind <> 'transcribe', a.created_at, a.id)
              < (jobs.kind = 'waveform', jobs.run_after, jobs.kind <> 'transcribe', jobs.created_at, jobs.id))`,
      })
      .from(jobs)
      .where(and(inArray(jobs.id, queued), sql`${jobs.runAfter} <= now()`));
    for (const r of rows) ahead.set(r.id, r.ahead);
  }

  const kinds = sql.join(
    JOB_KINDS.map((k) => sql`(${k})`),
    sql`, `,
  );
  const ids = sql.join(
    unfinished.map((j) => sql`${j.id}`),
    sql`, `,
  );
  // Only needed for queued jobs: every running job's estimated time left, and live worker slots.
  const slotStats = sql`,
      (select coalesce(json_agg(b.left_sec), '[]'::json) from (
        select greatest(0, e.est - extract(epoch from now() - j.started_at)) as left_sec
        from jobs j
        cross join lateral (select ${jobSize('j')} as size) z
        cross join lateral (select coalesce(
          case when z.size > 0 then z.size * (select v from per_size ps where ps.kind = j.kind) end,
          (select med from per_kind p where p.kind = j.kind),
          (select v from ovr)) as est) e
        where j.status = 'running' and j.started_at is not null and e.est is not null
        order by 1 limit ${MAX_WORKER_SLOTS}) b) as busy,
      (select least(coalesce(sum(least(greatest(w.concurrency, 0), ${MAX_WORKER_SLOTS})), 0),
          ${MAX_WORKER_SLOTS})::int
        from workers w
        where w.last_seen_at > now() - make_interval(secs => ${WORKER_STALE_SEC})) as capacity`;
  const [stats] = await tx.execute<{
    per_job: Record<string, number>;
    per_size: Record<string, number>;
    per_audio_sec: number | null;
    overall: number | null;
    /** Listed jobs' work size (jobSize), where known. */
    audio: Record<string, number>;
    video: Record<string, number>;
    elapsed: Record<string, number>;
    busy?: number[];
    capacity?: number;
  }>(sql`
    with recent as (
      select r.* from (values ${kinds}) k(kind)
      cross join lateral (
        select j.kind, extract(epoch from j.updated_at - j.started_at)::float as sec,
          ${jobSize('j')} as audio
        from jobs j
        where j.kind = k.kind and j.status = 'done' and j.started_at is not null
          -- A waveform job skipped for lack of ffmpeg took no time.
          and coalesce(j.progress, '') not like 'Skipped:%'
        order by j.updated_at desc
        limit ${ESTIMATE_SAMPLE}
      ) r
    ),
    per_kind as (
      select kind, percentile_cont(0.5) within group (order by sec) as med
      from recent group by kind),
    per_size as (
      select kind, percentile_cont(0.5) within group (order by sec / audio) as v
      from recent where audio > 0 group by kind),
    pas as (select v from per_size where kind = 'transcribe'),
    ovr as (select percentile_cont(0.5) within group (order by sec) as v from recent)
    select
      (select coalesce(json_object_agg(kind, med), '{}'::json) from per_kind) as per_job,
      (select coalesce(json_object_agg(kind, v), '{}'::json) from per_size) as per_size,
      (select v from pas) as per_audio_sec,
      (select v from ovr) as overall,
      (select coalesce(json_object_agg(j.id, z.size), '{}'::json)
        from jobs j cross join lateral (select ${jobSize('j')} as size) z
        where j.id in (${ids}) and z.size > 0) as audio,
      (select coalesce(json_object_agg(id, sec), '{}'::json) from (
        select j.id, case when jsonb_typeof(j.payload->'durationSec') = 'number'
          then (j.payload->>'durationSec')::float end as sec
        from jobs j where j.id in (${ids}) and j.kind = 'youtube_import') v
        where sec > 0) as video,
      (select coalesce(json_object_agg(j.id, extract(epoch from now() - j.started_at)), '{}'::json)
        from jobs j
        where j.id in (${ids}) and j.status = 'running' and j.started_at is not null) as elapsed
      ${ahead.size ? slotStats : sql``}`);

  // starts[p]: seconds until a slot is free for the job at queue position p.
  const starts: number[] = [];
  const maxPosition = Math.max(-1, ...ahead.values());
  if (stats?.busy && stats.overall != null && maxPosition >= 0) {
    const overall = stats.overall;
    const slots = Math.min(
      MAX_WORKER_SLOTS,
      Math.max(stats.capacity || env.workerConcurrency, stats.busy.length),
    );
    const free = [...stats.busy, ...Array<number>(Math.max(0, slots - stats.busy.length)).fill(0)]
      .sort((a, b) => a - b)
      .slice(0, slots);
    for (let p = 0; p <= maxPosition; p++) {
      if (p > 0) {
        // The job ahead takes the earliest free slot for the median duration.
        const next = free.shift()! + overall;
        const at = free.findIndex((t) => t > next);
        free.splice(at === -1 ? free.length : at, 0, next);
      }
      starts.push(free[0]!);
    }
  }

  const own = (j: Job): number | undefined => {
    const size = stats?.audio[j.id];
    const rate = stats?.per_size[j.kind];
    if (size && rate != null) return size * rate;
    return stats?.per_job[j.kind];
  };
  return list.map((j) => {
    const position = ahead.get(j.id);
    const out: T = position === undefined ? j : { ...j, queuePosition: position };
    const duration = own(j);
    if (duration === undefined) return out;
    let eta: number | undefined;
    const elapsed = stats?.elapsed[j.id];
    if (j.status === 'running' && elapsed !== undefined) eta = Math.max(0, duration - elapsed);
    else if (position !== undefined && starts[position] !== undefined)
      eta = starts[position] + duration;
    const video = stats?.video[j.id];
    if (eta !== undefined && opts.untilTranscript && video && stats?.per_audio_sec != null)
      eta += video * stats.per_audio_sec;
    return eta === undefined ? out : { ...out, etaSec: Math.round(eta) };
  });
}
