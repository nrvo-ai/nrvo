// AutoLogger as a kernel variant: its types (op inputs and outputs, database, change entities,
// realtime messages, job kinds, devices) and the hooks it gives the kernel at startup.

import {
  type ChangeEntity,
  type CompactOpOutputs,
  type OpOutputs,
  opInputs,
} from '@autologger/contract';
import {
  configureEmbeddings,
  configureKernel,
  scopeTopic,
  useClaimPolicy,
  useJobAnnouncer,
} from '@nrvo/kernel-pg';
import { configureStorage } from '@nrvo/kernel-pg/storage';
import { sql } from 'drizzle-orm';
import type { Sql } from 'postgres';
import { type BusMessage, changeMessage, publish, slimMessage } from './core/bus.ts';
import type { Db } from './db/client.ts';
import { env, storageConfigured } from './env.ts';
import { jobTopic, toJob } from './media/jobMessages.ts';

/** Background job kinds (handlers in worker/handlers.ts). */
export const JOB_KINDS = [
  'transcribe',
  'youtube_import',
  'waveform',
  'compile',
  'youtube_comments',
  'embed',
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

declare module '@nrvo/kernel-pg' {
  interface Names {
    changeEntity: ChangeEntity;
    jobKind: JobKind;
  }
  interface Register {
    inputs: typeof opInputs;
    outputs: OpOutputs;
    compactOutputs: CompactOpOutputs;
    db: Db;
    busMessage: BusMessage;
    /** A Companion device: the only show it may touch, and the session it targets. */
    device: { id: string; showId: string; targetSessionId: string | null };
  }
}

/** Called once by db/client.ts when the database client exists. */
export function setupKernel(db: Db, sqlClient: Sql): void {
  configureKernel({
    db,
    sqlClient,
    opInputs,
    busSlimmer: slimMessage,
    // Session changes reach the session socket's change log; show-level ones (wiki pages, event
    // buttons) the show socket's. Team-level changes have no socket: the team's list refetches.
    changeHint: (c) =>
      c.sessionId
        ? [scopeTopic('session', c.sessionId), { type: 'invalidate', entity: 'change' }]
        : c.showId
          ? [scopeTopic('show', c.showId), { type: 'invalidate', entity: 'change' }]
          : null,
  });
  // The queue's claims, progress and outcomes reach the job's session or show socket.
  useJobAnnouncer((job) => {
    const topic = jobTopic(job);
    if (topic) publish(topic, changeMessage('job', 'upsert', job.id, toJob(job)));
  });
  configureEmbeddings(() =>
    env.embed.url
      ? { url: env.embed.url, apiKey: env.embed.apiKey ?? null, model: env.embed.model }
      : null,
  );
  // Object storage (recordings, transcript runs, wiki uploads): off until S3 is configured.
  configureStorage(() =>
    storageConfigured
      ? {
          endpoint: env.s3.endpoint,
          publicEndpoint: env.s3.publicEndpoint,
          region: env.s3.region,
          bucket: env.s3.bucket!,
          accessKeyId: env.s3.accessKeyId ?? '',
          secretAccessKey: env.s3.secretAccessKey ?? '',
          forcePathStyle: env.s3.forcePathStyle,
        }
      : null,
  );
  useClaimPolicy({
    // A youtube_comments job of a team with a stored YouTube sign-in (team_youtube_cookies)
    // waits while YOUTUBE_COMMENTS_PER_TEAM of that team's run, since every request uses that
    // account (two workers claiming at the same instant can still overlap once; it is
    // politeness, not a lock). Teams without one fetch signed out: only per-kind slots limit them.
    where: sql`not (q.kind = 'youtube_comments' and exists (
      select 1 from sessions qs join shows qsh on qsh.id = qs.show_id
      join team_youtube_cookies yc on yc.team_id = qsh.team_id
      where qs.id = q.session_id and (
        select count(*) from kernel.jobs r
        join sessions rs on rs.id = r.session_id join shows rsh on rsh.id = rs.show_id
        where r.kind = 'youtube_comments' and r.status = 'running'
          and rsh.team_id = qsh.team_id) >= ${env.youtubeCommentsPerTeam}))
      -- Nightly accurate re-runs (worker/rerun.ts) hold a slot for their whole stt poll (hours):
      -- at most STT_RERUN_CONCURRENCY of them run at once across workers, so user transcriptions
      -- always find a free slot.
      and not (q.kind = 'transcribe' and q.payload->>'rerun' = 'true' and (
        select count(*) from kernel.jobs r
        where r.kind = 'transcribe' and r.status = 'running' and r.payload->>'rerun' = 'true'
      ) >= ${env.stt.rerunConcurrency})`,
    // Waveform jobs last (cosmetic; they never hold up imports or transcriptions), nightly
    // re-runs just before them (background upgrades yield to anything a user asked for), sweep
    // re-embeds before those (worker/embed.ts staleEmbeddedSessions), then
    // run_after, then transcriptions before other kinds, then created_at, then id. A follow-up
    // transcription is queued with run_after = its import's created_at (enqueueJob `after`), so
    // it takes its parent's place; the kind tie-break keeps it ahead of sibling imports inserted
    // in the same transaction (identical now() timestamps). id makes the order total.
    orderBy: sql`(q.kind = 'waveform'), (q.kind = 'transcribe' and coalesce(q.payload->>'rerun', '') = 'true'), (q.kind = 'embed' and coalesce(q.payload->>'sweep', '') = 'true'), q.run_after, (q.kind = 'transcribe') desc, q.created_at, q.id`,
  });
}

/** Ops register themselves on import. */
export async function loadOps(): Promise<void> {
  await import('./ops/index.ts');
}
