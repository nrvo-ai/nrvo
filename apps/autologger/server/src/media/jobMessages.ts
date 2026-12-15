// How a job appears to clients: its API shape and the topic its changes go to. No database
// access, so the kernel setup (src/kernel.ts) can announce queue changes with it.

import type { Job } from '@autologger/contract';
import type { JobRow } from '@nrvo/kernel-pg';

export function toJob(r: JobRow): Job {
  const payload = r.payload as {
    segmentId?: unknown;
    compilationId?: unknown;
    url?: unknown;
  } | null;
  const segmentId = payload?.segmentId;
  const compilationId = payload?.compilationId;
  const sourceUrl =
    r.kind === 'youtube_import' || r.kind === 'youtube_comments' ? payload?.url : undefined;
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    sessionId: r.sessionId,
    ...(typeof segmentId === 'string' ? { segmentId } : {}),
    ...(typeof sourceUrl === 'string' ? { sourceUrl } : {}),
    ...(typeof compilationId === 'string' ? { compilationId } : {}),
    error: r.error,
    progress: r.progress,
    startedAt: r.startedAt?.toISOString() ?? null,
    dismissedAt: r.dismissedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

/**
 * Where a job's realtime changes go: its session's topic, or its show's for show-level jobs
 * (compile). The show socket and jobs.list waits listen on both.
 */
export function jobTopic(job: JobRow): `scope:session:${string}` | `scope:show:${string}` | null {
  if (job.sessionId) return `scope:session:${job.sessionId}`;
  return job.showId ? `scope:show:${job.showId}` : null;
}
