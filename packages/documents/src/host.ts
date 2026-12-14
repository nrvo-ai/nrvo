// What the documents module needs from its variant. Everything outside the module's tables —
// spaces and who may do what there, realtime, the job queue, object key layout, and any approval
// rule stricter or looser than the default — is reached through these functions, which take
// plain ids and return plain values (in-process they share the op's transaction).
//
// Vocabulary: a *space* is where documents are collected (a Study course or research topic); it
// belongs to a team. Documents, sources (the allowlist), snapshots and sections are the module's.

import type { Ctx, DbOrTx, ScopeCtx } from '@nrvo/kernel-pg';
import type { TrustTier } from './contract/types.ts';

export type DocumentJobKind = 'doc_fetch' | 'doc_extract' | 'feed_poll';

export interface DocumentJob {
  kind: DocumentJobKind;
  /** doc_fetch: { documentId }; doc_extract: { snapshotId, documentId }; feed_poll: { sourceId }. */
  payload: Record<string, string>;
  spaceId: string;
  teamId: string;
  actorId: string | null;
}

/** What the approval policy sees when a URL is proposed. */
export interface ApprovalCandidate {
  spaceId: string;
  url: string;
  host: string;
  /** The most trusted `domain` entry the URL falls under (urls.ts entryScope), if any. */
  source: { id: string; kind: string; trust: TrustTier } | null;
  /** The space's whole allowlist, for a policy that looks at every entry (e.g. with entryScope). */
  sources: { id: string; kind: string; value: string; trust: TrustTier }[];
  /** How the proposal arrived ('web', 'mcp', 'feed'). */
  via: string;
}

export interface DocumentsHost {
  /**
   * Check the actor's access to a space and return its team; a missing space or no read access
   * answers not_found, too little access forbidden. 'manage' = may approve documents and edit the
   * allowlist (owners/admins).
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
  /** Tell the space's clients from a job (no op context): a document's snapshot changed. */
  notify(spaceId: string, documentId: string): void;
  /** Queue a background job (the variant's queue; its worker calls the module's handlers). */
  enqueue(db: DbOrTx, job: DocumentJob): Promise<void>;
  /**
   * Whether a doc_fetch or doc_extract job for this document (payload `documentId`) is queued or
   * running. documents.refetch refuses while one is.
   */
  hasActiveDocumentJob(db: DbOrTx, documentId: string): Promise<boolean>;
  /**
   * Whether a feed_poll job for this source (payload `sourceId`) is queued or running.
   * sources.poll refuses while one is.
   */
  hasActiveFeedPoll(db: DbOrTx, sourceId: string): Promise<boolean>;
  /** Object key for a snapshot's raw bytes. */
  storageKey(spaceId: string, documentId: string, snapshotId: string, ext: string): string;
  /**
   * Optional approval rule. Return 'approved' or 'proposed' to decide, undefined for the default:
   * approved when the URL's domain is on the allowlist at primary or reputable trust, else proposed.
   */
  approvalPolicy?(
    ctx: ScopeCtx,
    candidate: ApprovalCandidate,
  ): Promise<'approved' | 'proposed' | undefined>;
}
