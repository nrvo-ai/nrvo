// Input schemas and outputs of the module's internal ops on Workers (surfaces ['internal']): the
// steps of the fetch and feed Workflows, run in the space's object as the system. The app adds
// documentJobOpInputs to its op inputs, as it does documentOpInputs.

import { z } from 'zod';
import type { FeedRequest, FetchRequest } from '../service/contract.ts';

const id = z.string().min(1).max(200);

const fetchedMeta = z.object({
  finalUrl: z.string(),
  contentType: z.string(),
  etag: z.string().nullable(),
  lastModified: z.string().nullable(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

const extractResult = z.object({
  title: z.string().nullable(),
  text: z.string(),
  sections: z.array(
    z.object({
      path: z.string(),
      heading: z.string(),
      trail: z.array(z.string()),
      level: z.number().int(),
      start: z.number().int().nonnegative(),
      end: z.number().int().nonnegative(),
      page: z.number().int().nullable(),
    }),
  ),
  licence: z.string().nullable(),
  extractor: z.string(),
});

const feedResult = z.union([
  z.object({ unchanged: z.literal(true) }),
  z.object({
    unchanged: z.literal(false),
    items: z.array(
      z.object({
        url: z.string(),
        title: z.string().nullable(),
        publishedAt: z.string().nullable(),
        authors: z.array(z.string()),
      }),
    ),
    etag: z.string().nullable(),
    lastModified: z.string().nullable(),
  }),
]);

export const documentJobOpInputs = {
  'documents.jobPlan': z.object({ jobId: id, documentId: id }),
  'documents.jobFetched': z.object({
    jobId: id,
    documentId: id,
    /** The extraction job's id, from jobPlan: a step run again starts no second one. */
    extractJobId: id,
    /** The new snapshot's id (spaceScopedId('dsn', spaceId)): the R2 key names it. */
    snapshotId: id,
    /** Null: not modified (304), nothing stored. */
    meta: fetchedMeta.nullable(),
    /** Where the bytes are in R2; null when they were not stored (same hash as the latest). */
    objectKey: z.string().nullable(),
  }),
  'documents.jobExtracted': z.object({ jobId: id, snapshotId: id, result: extractResult }),
  'documents.jobFailed': z.object({
    jobId: id,
    documentId: id.optional(),
    sourceId: id.optional(),
    /** An extraction's snapshot: its extractError is set too. */
    snapshotId: id.optional(),
    message: z.string(),
  }),
  'sources.jobPlan': z.object({ jobId: id, sourceId: id }),
  'sources.jobPolled': z.object({ jobId: id, sourceId: id, result: feedResult }),
  'sources.sweep': z.object({ spaceId: id }),
};

/** What a fetch Workflow needs to fetch a document (documents.jobPlan). */
export interface DocFetchPlan {
  request: FetchRequest;
  /** The latest snapshot's sha256: equal bytes are not stored again. */
  latestHash: string | null;
  /** Ids for this run, made once in the plan step (a step run again reuses them). */
  snapshotId: string;
  extractJobId: string;
}

/** What a fetch step learns: the extraction to run next (all null: nothing to extract). */
export interface JobFetchedResult {
  extractJobId: string | null;
  snapshotId: string | null;
  objectKey: string | null;
  contentType: string | null;
  finalUrl: string | null;
  /** The fetch job's outcome in a line (the Workflow's result when nothing is extracted). */
  summary: string;
}

export interface DocumentJobOpOutputs {
  'documents.jobPlan': DocFetchPlan | null;
  'documents.jobFetched': JobFetchedResult;
  'documents.jobExtracted': { sections: number; chars: number };
  'documents.jobFailed': { failed: boolean };
  'sources.jobPlan': FeedRequest | null;
  'sources.jobPolled': { summary: string };
  'sources.sweep': { started: number };
}
