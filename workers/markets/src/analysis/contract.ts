// The Worker's mirror of the analysis service's wire contract (docs/developers/market-analysis-v1.md;
// the service's models are services/analysis/src/analysis/contract.py). A contract change updates
// the service, this file and the doc in one commit. Wire JSON is camelCase; objects take no extra
// fields (the service's models forbid them).

import { z } from 'zod';

/** Every id on the wire: never needs percent-encoding in a path. */
export const Id = z.string().regex(/^[a-z0-9_]+$/, 'ids are [a-z0-9_]+');
/**
 * The id of a desk's authored row (exposure, label, membership): lowercase letters, digits, `_`
 * and `.`, at most 128 (newScopedId's ids fit; the service does not depend on their layout).
 * Never in a path.
 */
export const AuthoredId = z
  .string()
  .regex(/^[a-z0-9_.]{1,128}$/, 'authored ids are [a-z0-9_.], 1 to 128 characters');
/** ISO 8601 UTC with milliseconds and a literal Z. */
export const Time = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'times are YYYY-MM-DDTHH:MM:SS.sssZ');
/** A real calendar day, YYYY-MM-DD. */
export const Day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'dates are YYYY-MM-DD')
  .refine((d) => {
    const t = new Date(`${d}T00:00:00.000Z`);
    return !Number.isNaN(t.getTime()) && t.toISOString().startsWith(d);
  }, 'not a real date');

export const Exposure = z.strictObject({
  id: AuthoredId,
  fromId: Id,
  toId: Id,
  kind: z.enum(['supplier', 'customer', 'input_cost', 'competitor', 'holding', 'route', 'other']),
  effect: z.enum(['positive', 'negative', 'unknown']),
  strength: z.number().min(0).max(1),
  citationDate: Day.nullable(),
  knownAt: Time,
});

export const Label = z.strictObject({
  id: AuthoredId,
  name: z.string(),
  level: z.number().int().min(0),
  specialist: z.string(),
  weighting: z.literal('equal'),
  knownAt: Time,
});

const membership = {
  id: AuthoredId,
  labelId: AuthoredId,
  since: Day.nullable(),
  until: Day.nullable(),
  knownAt: Time,
};

/** An asset (memberId: an entity id) or a child label (memberId: its authored id) in a label. */
export const Membership = z.discriminatedUnion('memberKind', [
  z.strictObject({ ...membership, memberKind: z.literal('asset'), memberId: Id }),
  z.strictObject({ ...membership, memberKind: z.literal('label'), memberId: AuthoredId }),
]);

export const AuthoredSnapshot = z.strictObject({
  seq: z.number().int(),
  at: Time,
  exposures: z.array(Exposure),
  labels: z.array(Label),
  memberships: z.array(Membership),
  referencedRunIds: z.array(Id),
});

export const RunRequest = z.strictObject({
  key: Id,
  /** The desk the run belongs to (its team id): reads and bases never cross owners. */
  owner: Id,
  scope: z.enum(['full', 'authored']),
  baseRunId: Id.nullable().default(null),
  /** An ingest's key: the run stays queued until that ingest has finished, whatever its result. */
  afterIngest: Id.nullable().default(null),
  snapshot: AuthoredSnapshot,
});

export const Orphan = z.strictObject({
  source: z.enum(['exposure', 'membership']),
  /** The exposure's or the membership's own id. */
  id: AuthoredId,
  entityId: Id,
});

export const Run = z.strictObject({
  runId: Id,
  key: Id,
  owner: Id,
  scope: z.enum(['full', 'authored']),
  baseRunId: Id.nullable(),
  snapshotSeq: z.number().int(),
  /** The snapshot's `at`: when the authored data the run is built from was taken. */
  snapshotAt: Time,
  status: z.enum(['queued', 'running', 'done', 'failed']),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
  orphans: z.array(Orphan),
});

export const IngestSourceName = z.enum(['listings', 'drivers', 'bars', 'companies']);

export const IngestRequest = z
  .strictObject({
    key: Id,
    /** Null: every source. */
    sources: z.array(IngestSourceName).min(1).nullable().default(null),
    /** Tickers as the listings files spell them; null (and not allSymbols): the assets tracked. */
    symbols: z.array(z.string().min(1)).min(1).max(2000).nullable().default(null),
    allSymbols: z.boolean().default(false),
  })
  .refine((r) => !(r.symbols && r.allSymbols), 'symbols and allSymbols do not go together');

export const IngestSource = z.strictObject({
  source: IngestSourceName,
  /** unconfigured: a setting that the source needs is missing, so it was not asked (see message). */
  status: z.enum(['pending', 'running', 'done', 'failed', 'unconfigured']),
  startedAt: Time.nullable(),
  finishedAt: Time.nullable(),
  message: z.string().nullable(),
  requested: z.number().int(),
  fetched: z.number().int(),
  failed: z.number().int(),
  rows: z.number().int(),
});

export const Ingest = z.strictObject({
  ingestId: Id,
  key: Id,
  /** Of the sources that were asked: done: all; partial: some failed; failed: all, or none was asked. */
  status: z.enum(['queued', 'running', 'done', 'partial', 'failed']),
  requestedAt: Time,
  startedAt: Time.nullable(),
  finishedAt: Time.nullable(),
  sources: z.array(IngestSource),
});

export const ReadRequest = z.strictObject({
  name: z.string().min(1),
  owner: Id,
  params: z.record(z.string(), z.unknown()).default({}),
  asOf: Day.nullable().default(null),
  mask: Id.nullable().default(null),
  runId: Id.nullable().default(null),
  limit: z.number().int().min(1).max(2000).default(200),
});

export const ReadResult = z.strictObject({
  runId: Id,
  baseRunId: Id.nullable(),
  snapshotSeq: z.number().int(),
  snapshotAt: Time,
  rows: z.array(z.record(z.string(), z.unknown())),
  truncated: z.boolean(),
});

export const QueryRequest = z.strictObject({
  sql: z.string().min(1),
  owner: Id,
  runId: Id.nullable().default(null),
  mask: Id.nullable().default(null),
  limit: z.number().int().min(1).max(2000).default(500),
  timeoutMs: z.number().int().min(1).max(30000).default(15000),
});

export const QueryResult = z.strictObject({
  runId: Id,
  baseRunId: Id.nullable(),
  snapshotSeq: z.number().int(),
  snapshotAt: Time,
  columns: z.array(z.string()),
  rows: z.array(z.array(z.unknown())),
  truncated: z.boolean(),
});

export const EntityHit = z.strictObject({
  id: Id,
  kind: z.string(),
  ticker: z.string().nullable(),
  name: z.string().nullable(),
  score: z.number().int(),
  /** The ticker or name shown is valid on asOf, but nothing says it was public by then. */
  backfilled: z.boolean(),
});

export const SchemaTable = z.strictObject({
  /** Qualified as a query writes it: `run.<table>`, `cat.<table>` or `mkt.<table>`. */
  name: z.string(),
  schema: z.enum(['run', 'cat', 'mkt']),
  kind: z.enum(['causal', 'windowed', 'metadata', 'catalog', 'market']),
  columns: z.array(z.strictObject({ name: z.string(), type: z.string() })),
});

export const SchemaResult = z.strictObject({ tables: z.array(SchemaTable) });

export const ServiceError = z.object({
  code: z.string(),
  message: z.string(),
  permanent: z.boolean(),
});

export type Exposure = z.infer<typeof Exposure>;
export type Label = z.infer<typeof Label>;
export type Membership = z.infer<typeof Membership>;
export type AuthoredSnapshot = z.infer<typeof AuthoredSnapshot>;
export type RunRequest = z.input<typeof RunRequest>;
export type Orphan = z.infer<typeof Orphan>;
export type Run = z.infer<typeof Run>;
export type IngestRequest = z.input<typeof IngestRequest>;
export type Ingest = z.infer<typeof Ingest>;
export type ReadRequest = z.input<typeof ReadRequest>;
export type ReadResult = z.infer<typeof ReadResult>;
export type QueryRequest = z.input<typeof QueryRequest>;
export type QueryResult = z.infer<typeof QueryResult>;
export type EntityHit = z.infer<typeof EntityHit>;
export type SchemaResult = z.infer<typeof SchemaResult>;
export type ServiceError = z.infer<typeof ServiceError>;

/** GET /entities: exactly one of a search (`q`) or a lookup by id (`ids`, at most 50). */
export type EntitiesRequest =
  | { q: string; asOf?: string; limit?: number }
  | { ids: string[]; asOf?: string };

/** At most this many ids per GET /entities?ids= call. */
export const MAX_ENTITY_IDS = 50;
