// What the documents module on Workers needs from the app that hosts it (Study's space objects).
// Spaces, access, realtime and the job queue are the host's; documents, sources, snapshots and
// sections are the module's tables in the same object. Plain ids in, plain values out; every
// function runs inside the op's transaction.

import type { Ctx, ScopeCtx } from '@nrvo/kernel';
import type { TrustTier } from '../contract/types.ts';

export type DocumentJobKind = 'doc_fetch' | 'doc_extract' | 'feed_poll';

export interface JobPatch {
  status?: 'queued' | 'running' | 'done' | 'failed';
  progress?: string | null;
  error?: string | null;
}

/** What the approval policy sees when a URL is proposed (as on Postgres, ../host.ts). */
export interface ApprovalCandidate {
  spaceId: string;
  url: string;
  host: string;
  source: { id: string; kind: string; trust: TrustTier } | null;
  sources: { id: string; kind: string; value: string; trust: TrustTier }[];
  via: string;
}

export interface DocumentsWorkerHost {
  /**
   * The caller's access to a space held by this object: its team. No read access answers
   * not_found, too little access forbidden ('manage' = owners/admins).
   */
  requireSpace(
    ctx: ScopeCtx,
    spaceId: string,
    need: 'read' | 'write' | 'manage',
  ): Promise<{ teamId: string }>;
  /** Tell the space's clients a document or source changed (after commit). */
  publish(
    ctx: Ctx,
    spaceId: string,
    change: { entity: 'document' | 'doc_source'; id: string },
  ): void;
  /**
   * Write a queued job row in this transaction and start it after commit; returns the job id.
   * `running`: the caller's Workflow runs it itself (an extraction after its fetch): the row is
   * written as running and nothing is started. `id`: the job's id, made earlier (a Workflow step
   * run again finds its job there and starts nothing new).
   */
  startJob(
    ctx: Ctx,
    job: { kind: DocumentJobKind; spaceId: string; documentId?: string; sourceId?: string },
    opts?: { running?: boolean; id?: string },
  ): Promise<string>;
  /** Change a job row (status, progress, error) and tell the space's clients. */
  updateJob(ctx: Ctx, jobId: string, patch: JobPatch): Promise<void>;
  /** Whether a job of `kinds` for this document or source is queued or running. */
  hasActiveJob(
    ctx: Pick<Ctx, 'db'>,
    q: { kinds: DocumentJobKind[]; documentId?: string; sourceId?: string },
  ): Promise<boolean>;
  /** Optional approval rule; undefined keeps the default (defaultApproval). */
  approvalPolicy?(
    ctx: ScopeCtx,
    c: ApprovalCandidate,
  ): Promise<'approved' | 'proposed' | undefined>;
}
