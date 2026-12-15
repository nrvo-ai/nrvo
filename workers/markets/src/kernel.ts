// The market Worker as a kernel variant: its op input schemas, its types (op outputs, change
// entities, realtime messages) and its change entities, given to the kernel once at module load.

import { type TokenInfo, tokenOpInputs } from '@nrvo/host';
import { registerChangeEntity, scopeTopic, useOpInputs } from '@nrvo/kernel';
import { z } from 'zod';
import {
  type Citation,
  EXPOSURE_EFFECTS,
  EXPOSURE_KINDS,
  exposures,
  labels,
  memberships,
  type NoteRef,
  notes,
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
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
  .refine((d) => new Date(`${d}T00:00:00.000Z`).toISOString().startsWith(d), 'Not a real date.');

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
    citationDate: day.nullable().optional(),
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
  'changes.list': z.object({
    deskId,
    limit: z.number().int().min(1).max(200).default(50),
  }),
  'changes.revert': z.object({ changeId: itemId }),
  'changes.revertGroup': z.object({ groupId: itemId }),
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

/** Realtime messages, on `scope:desk:<deskId>`: a client refetches on these. */
export type MarketBusMessage = { type: 'invalidate'; entity: ChangeEntity; id?: string };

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
      'changes.list': ChangeOut[];
      'changes.revert': { changeId: string };
      'changes.revertGroup': { groupId: string; reverted: number };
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
    async afterRevert(ctx, c) {
      if (c.teamId)
        ctx.publish(scopeTopic('desk', c.teamId), { type: 'invalidate', entity, id: c.entityId });
    },
  });
