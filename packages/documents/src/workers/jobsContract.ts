// Input schemas and outputs of the module's internal ops on Workers (surfaces ['internal']): the
// steps of the fetch and feed Workflows, run in the space's object as the system. The app adds
// documentJobOpInputs to its op inputs, as it does documentOpInputs.

import { z } from 'zod';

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

export const documentJobOpInputs = {
  'documents.jobFetched': z.object({
    jobId: id,
    documentId: id,
    /** The new snapshot's id (spaceScopedId('dsn', spaceId)): the R2 key names it. */
    snapshotId: id,
    /** Null: not modified (304), nothing stored. */
    meta: fetchedMeta.nullable(),
    /** Where the bytes are in R2; null when they were not stored (same hash as the latest). */
    objectKey: z.string().nullable(),
  }),
  'documents.jobExtracted': z.object({ jobId: id, snapshotId: id, result: extractResult }),
};

/** What a fetch step learns: the extraction to run next (all null: nothing to extract). */
export interface JobFetchedResult {
  extractJobId: string | null;
  snapshotId: string | null;
  objectKey: string | null;
  contentType: string | null;
  finalUrl: string | null;
}

export interface DocumentJobOpOutputs {
  'documents.jobFetched': JobFetchedResult;
  'documents.jobExtracted': { sections: number; chars: number };
}
