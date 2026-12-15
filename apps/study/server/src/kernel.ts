// Study as a kernel variant: its types (op inputs and outputs, database, change entities, job
// kinds) and the hooks it gives the kernel at startup. Mirrors apps/autologger/server/src/kernel.ts.

import {
  configureEmbeddings,
  configureKernel,
  publish,
  scopeTopic,
  useJobAnnouncer,
} from '@nrvo/kernel-pg';
import { configureStorage } from '@nrvo/kernel-pg/storage';
import type { Sql } from 'postgres';
import { type StudyCompactOpOutputs, type StudyOpOutputs, studyOpInputs } from './contract.ts';
import type { Db } from './db.ts';
import { env, storageConfigured } from './env.ts';

/** Background job kinds (handlers in worker.ts). */
export const JOB_KINDS = [
  'doc_fetch',
  'doc_extract',
  'feed_poll',
  'knowledge_export',
  'youtube_import',
  'transcribe',
  // The media module's kind (its activeTranscribeJob helper names it); Study never queues it.
  'waveform',
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export type ChangeEntity =
  | 'space'
  | 'space_proposals'
  | 'document'
  | 'document_triage'
  | 'doc_source'
  | 'wiki_page'
  | 'wiki_gate_result'
  | 'wiki_approval'
  | 'recording'
  // The transcripts module's entities (transcript.* edits; show_transcription is never written:
  // Study does not mount transcript.promote).
  | 'transcript_edit'
  | 'session_speaker'
  | 'speaker_voiceprint'
  | 'stt_run'
  | 'transcript_segment'
  | 'show_transcription';

/** A job's state in its realtime message (jobs.list waitSec wakes on status changes). */
export interface JobAnnouncement {
  status: string;
  kind: string;
}

/**
 * Realtime messages: Study's web app refetches on these (no socket yet). They also cross
 * processes through Postgres NOTIFY (the worker's job updates reach the API's jobs.list waits).
 */
export type StudyBusMessage = {
  type: 'invalidate';
  entity: string;
  id?: string;
  job?: JobAnnouncement;
};

declare module '@nrvo/kernel-pg' {
  interface Names {
    changeEntity: ChangeEntity;
    jobKind: JobKind;
  }
  interface Register {
    inputs: typeof studyOpInputs;
    outputs: StudyOpOutputs;
    compactOutputs: StudyCompactOpOutputs;
    db: Db;
    busMessage: StudyBusMessage;
    device: { id: string };
  }
}

/** Called once by db.ts when the database client exists. */
export function setupKernel(db: Db, sqlClient: Sql): void {
  configureKernel({
    db,
    sqlClient,
    opInputs: studyOpInputs,
    // The modules' scope field is showId; in Study it is a space id, so spaceId works too.
    inputAliases: { spaceId: 'showId' },
    // A space's changes invalidate its change list.
    changeHint: (c) =>
      c.showId ? [scopeTopic('space', c.showId), { type: 'invalidate', entity: 'change' }] : null,
  });
  // The queue's claims and outcomes reach the job's space topic (jobs.list waitSec).
  useJobAnnouncer((job) => {
    if (job.showId)
      publish(scopeTopic('space', job.showId), {
        type: 'invalidate',
        entity: 'job',
        id: job.id,
        job: { status: job.status, kind: job.kind },
      });
  });
  configureEmbeddings(() =>
    env.embed.url ? { url: env.embed.url, apiKey: env.embed.apiKey, model: env.embed.model } : null,
  );
  // Object storage (raw document bytes, wiki uploads): off until S3 is configured.
  configureStorage(() =>
    storageConfigured
      ? {
          endpoint: env.s3.endpoint!,
          publicEndpoint: env.s3.publicEndpoint!,
          region: env.s3.region,
          bucket: env.s3.bucket!,
          accessKeyId: env.s3.accessKeyId ?? '',
          secretAccessKey: env.s3.secretAccessKey ?? '',
          forcePathStyle: env.s3.forcePathStyle,
        }
      : null,
  );
}
