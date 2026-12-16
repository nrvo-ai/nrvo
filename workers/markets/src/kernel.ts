// The market Worker as a kernel variant: its op input schemas, its types (op outputs, change
// entities, realtime messages) and its change entities, given to the kernel once at module load.

import { type TokenInfo, tokenOpInputs } from '@nrvo/host';
import { registerChangeEntity, scopeTopic, useOpInputs } from '@nrvo/kernel';
import { z } from 'zod';
import {
  Day,
  type EntityHit,
  type QueryResult,
  type ReadResult,
  type Run,
} from './analysis/contract.ts';
import { labelRevertGuard, membershipRevertGuard } from './revertGuards.ts';
import {
  type Citation,
  type Evidence,
  EXPOSURE_EFFECTS,
  EXPOSURE_KINDS,
  exposures,
  labels,
  memberships,
  type NoteRef,
  notes,
  RUN_SCOPES,
  type RUN_STATUSES,
} from './schema/desk.ts';

const deskId = z
  .string()
  .min(1)
  .max(64)
  .describe('The desk: the id of the team that owns it (from desks_list).');
const itemId = z.string().min(1).max(128);
/**
 * An entity id as given: checked against the analysis service in the op (an unknown id, or a
 * ticker, is refused with the closest matches), so any text is accepted here.
 */
const entityId = z.string().trim().min(1).max(64);
const citation: z.ZodType<Citation> = z.union([
  z.strictObject({
    accession: z
      .string()
      .regex(/^\d{10}-\d{2}-\d{6}$/, 'An SEC accession number: 0000950170-23-012345.'),
    section: z.string().trim().min(1).max(200),
    quote: z.string().trim().min(1).max(2000),
  }),
  z.strictObject({ anchor: z.string().trim().min(1).max(500) }),
]);

const noteRef: z.ZodType<NoteRef> = z.strictObject({
  kind: z.enum(['exposure', 'label', 'note', 'entity', 'anchor', 'filing', 'run']),
  ref: z.string().trim().min(1).max(500),
  runId: z.string().min(1).max(64).optional(),
});

const evidence: z.ZodType<Evidence> = z.strictObject({
  kind: z.enum(['exposure', 'anchor', 'filing', 'run']),
  ref: z.string().trim().min(1).max(500),
  runId: z.string().min(1).max(64).optional(),
});

export const marketOpInputs = {
  ...tokenOpInputs,
  'desks.list': z.object({}),
  'exposures.upsert': z.object({
    deskId,
    id: itemId.optional(),
    fromId: entityId,
    toId: entityId,
    kind: z.enum(EXPOSURE_KINDS),
    effect: z.enum(EXPOSURE_EFFECTS),
    strength: z.number().min(0).max(1),
    citationDate: Day.nullable().optional(),
    citations: z.array(citation).max(20),
    note: z.string().max(4000).optional(),
  }),
  'exposures.delete': z.object({ deskId, id: itemId }),
  'notes.upsert': z.object({
    deskId,
    id: itemId.optional(),
    kind: z.enum(['note', 'writeup']),
    title: z.string().trim().min(1).max(200),
    body: z.string().max(100_000),
    refs: z.array(noteRef).max(100),
  }),
  'notes.delete': z.object({ deskId, id: itemId }),
  'labels.upsert': z.object({
    deskId,
    id: itemId.optional(),
    name: z.string().trim().min(1).max(200),
    description: z.string().max(4000).default(''),
    level: z.number().int().min(0).max(10),
    specialist: z.string().trim().min(1).max(100),
    evidence: z.array(evidence).max(100),
  }),
  'labels.delete': z.object({ deskId, id: itemId }),
  'labels.addMember': z.object({
    deskId,
    labelId: itemId,
    memberKind: z.enum(['asset', 'label']),
    memberId: z.string().trim().min(1).max(128),
    since: Day.nullable().optional(),
  }),
  'labels.endMember': z.object({ deskId, membershipId: itemId, until: Day }),
  'labels.removeMember': z.object({ deskId, membershipId: itemId }),
  'graph.neighbors': z.object({
    deskId,
    entityId,
    depth: z.number().int().min(1).max(3).default(1),
    limit: z.number().int().min(1).max(200).default(50),
    direction: z.enum(['out', 'in', 'both']).default('both'),
  }),
  'authored.list': z.object({
    deskId,
    kind: z.enum(['exposure', 'label', 'membership', 'note']),
    labelId: itemId.optional(),
    limit: z.number().int().min(1).max(200).default(50),
    cursor: z.string().min(1).max(200).optional(),
  }),
  'market.entities': z
    .object({
      deskId,
      q: z.string().trim().min(1).max(200).optional(),
      ids: z.array(z.string().min(1).max(64)).min(1).max(50).optional(),
      asOf: Day.optional(),
      limit: z.number().int().min(1).max(50).default(10),
    })
    .refine((i) => (i.q === undefined) !== (i.ids === undefined), {
      message: 'Pass exactly one of q (a search) and ids (a lookup).',
    }),
  'market.read': z.object({
    deskId,
    name: z.string().trim().min(1).max(100),
    params: z.record(z.string(), z.unknown()).default({}),
    asOf: Day.optional(),
    runId: z.string().min(1).max(64).optional(),
    limit: z.number().int().min(1).max(2000).default(200),
  }),
  'market.query': z.object({
    deskId,
    sql: z.string().min(1).max(20_000),
    runId: z.string().min(1).max(64).optional(),
    limit: z.number().int().min(1).max(2000).default(500),
    timeoutMs: z.number().int().min(1).max(30_000).default(15_000),
  }),
  'changes.list': z.object({
    deskId,
    limit: z.number().int().min(1).max(200).default(50),
  }),
  'changes.revert': z.object({ changeId: itemId }),
  'changes.revertGroup': z.object({ groupId: itemId }),
  'runs.start': z.object({ deskId, scope: z.enum(RUN_SCOPES) }),
  'runs.nightly': z.object({
    deskId,
    night: Day.describe("The night's UTC date, YYYY-MM-DD."),
  }),
  'runs.list': z.object({
    deskId,
    limit: z.number().int().min(1).max(100).default(20),
  }),
  'runs.get': z.object({ deskId, id: itemId }),
};

export interface ExposureOut {
  id: string;
  deskId: string;
  fromId: string;
  toId: string;
  kind: (typeof EXPOSURE_KINDS)[number];
  effect: (typeof EXPOSURE_EFFECTS)[number];
  strength: number;
  citationDate: string | null;
  citations: Citation[];
  note: string;
  createdAt: string;
  updatedAt: string;
}

export interface NoteOut {
  id: string;
  deskId: string;
  kind: 'note' | 'writeup';
  title: string;
  body: string;
  refs: NoteRef[];
  createdAt: string;
  updatedAt: string;
}

export interface LabelOut {
  id: string;
  deskId: string;
  name: string;
  description: string;
  level: number;
  specialist: string;
  weighting: 'equal';
  evidence: Evidence[];
  createdAt: string;
  updatedAt: string;
}

export interface MembershipOut {
  id: string;
  deskId: string;
  labelId: string;
  memberKind: 'asset' | 'label';
  memberId: string;
  since: string | null;
  until: string | null;
  createdAt: string;
  updatedAt: string;
}

/** authored.list: one page of the desk's items of `kind` (an item's shape is that kind's), newest-updated first. */
export interface AuthoredListOut {
  items: (ExposureOut | LabelOut | MembershipOut | NoteOut)[];
  nextCursor: string | null;
}

/** An exposure reached by graph.neighbors: `depth` is its hops from the start entity (1 = touches it). */
export type NeighborEdge = ExposureOut & { depth: number };

export interface ChangeOut {
  id: string;
  at: string;
  op: string;
  entity: ChangeEntity;
  entityId: string;
  kind: 'create' | 'update' | 'delete';
  summary: string;
  via: string;
  clientName: string | null;
  actorName: string | null;
  revertedAt: string | null;
  groupId: string | null;
}

export type ChangeEntity = 'exposure' | 'label' | 'membership' | 'note';

/** A desk's analysis run (runs.start, runs.list). */
export interface RunOut {
  id: string;
  deskId: string;
  scope: (typeof RUN_SCOPES)[number];
  /** The change sequence of the authored snapshot the run is computed from. */
  snapshotSeq: number;
  serviceRunId: string | null;
  status: (typeof RUN_STATUSES)[number];
  error: string | null;
  requestedBy: string;
  createdAt: string;
}

/** runs.get: the desk's row, the service's run, and why either is not further along. */
export interface RunDetail {
  run: RunOut;
  service: Run | null;
  /** Why `service` is null although the run started (the service could not be asked). */
  serviceError: string | null;
  /** A queued run still in the desk's outbox: failed deliveries so far and the next try. */
  delivery: { attempts: number; nextAttemptAt: string } | null;
}

/** Realtime messages, on `scope:desk:<deskId>`: a client refetches on these. */
export type MarketBusMessage = {
  type: 'invalidate';
  entity: ChangeEntity | 'run';
  id?: string;
};

declare module '@nrvo/kernel' {
  interface Names {
    changeEntity: ChangeEntity;
  }
  interface Register {
    inputs: typeof marketOpInputs;
    outputs: {
      'tokens.list': TokenInfo[];
      'tokens.create': { token: string; tokenInfo: TokenInfo };
      'tokens.revoke': { revoked: true };
      'desks.list': { deskId: string; name: string }[];
      'exposures.upsert': ExposureOut;
      'exposures.delete': { id: string; deleted: true };
      'notes.upsert': NoteOut;
      'notes.delete': { id: string; deleted: true };
      'labels.upsert': LabelOut;
      'labels.delete': { id: string; deleted: true };
      'labels.addMember': MembershipOut;
      'labels.endMember': MembershipOut;
      'labels.removeMember': { id: string; deleted: true };
      'graph.neighbors': { edges: NeighborEdge[]; truncated: boolean };
      'authored.list': AuthoredListOut;
      'market.entities': EntityHit[];
      'market.read': ReadResult;
      'market.query': QueryResult;
      'changes.list': ChangeOut[];
      'changes.revert': { changeId: string };
      'changes.revertGroup': { groupId: string; reverted: number };
      'runs.start': RunOut;
      'runs.nightly': RunOut;
      'runs.list': RunOut[];
      'runs.get': RunDetail;
    };
    compactOutputs: Record<never, never>;
    busMessage: MarketBusMessage;
    device: { id: string };
  }
}

useOpInputs(marketOpInputs);

// Every authored table is restored by the kernel's generic undo; the desk's clients refetch.
for (const [entity, table] of [
  ['exposure', exposures],
  ['label', labels],
  ['membership', memberships],
  ['note', notes],
] as const)
  registerChangeEntity(entity, {
    table,
    ...(entity === 'label'
      ? labelRevertGuard
      : entity === 'membership'
        ? membershipRevertGuard
        : {}),
    async afterRevert(ctx, c) {
      if (c.teamId)
        ctx.publish(scopeTopic('desk', c.teamId), { type: 'invalidate', entity, id: c.entityId });
    },
  });
