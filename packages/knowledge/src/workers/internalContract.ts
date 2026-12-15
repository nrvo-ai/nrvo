// Inputs and outputs of the knowledge module's internal ops on Workers: what crosses between a
// team's objects for the wiki (system only, never on the web or MCP).

import { z } from 'zod';
import type { MoveCheck } from './move.ts';
import type { TeamView } from './view.ts';

const Id = z.string().min(1).max(200);

export const knowledgeInternalOpInputs = {
  /** A space's index message, applied in the team object (its outbox delivers it). */
  'wiki.applyIndex': z.object({ teamId: Id, message: z.object({ kind: z.string() }).loose() }),
  /** What a space op needs of its team (TeamViewQuery), read in the team object. */
  'wiki.teamView': z.object({ teamId: Id, query: z.object({}).loose() }),
  /** Re-send a space's whole wiki to its team's index (rebuilds it). */
  'graph.resend': z.object({ spaceId: Id }),
  /** wiki.move's `prepare` asks the destination wiki whether the page would clash there. */
  'wiki.moveCheck': z.object({
    showId: Id.optional(),
    teamId: Id.optional(),
    title: z.string(),
    aliases: z.array(z.string()),
    bodyMd: z.string(),
  }),
  /** A page moved into this wiki under its new id (the source's outbox; idempotent). */
  'wiki.moveIn': z
    .object({
      showId: Id.optional(),
      teamId: Id.optional(),
      newId: Id,
      page: z.object({}).loose(),
      revisions: z.array(z.object({}).loose()),
      fromLabel: z.string(),
      moverId: z.string(),
      moverVia: z.string().optional(),
    })
    .loose(),
  /** A team page's move into a space undone in that space: bring the team page back. */
  'wiki.moveBack': z.object({ teamId: Id, pageId: Id, toLabel: z.string() }),
  /** A move undone at its source: remove the copy unless edited since (the source's outbox). */
  'wiki.moveUndo': z.object({
    showId: Id.optional(),
    teamId: Id.optional(),
    newId: Id,
    revision: z.number().int(),
    fromLabel: z.string(),
  }),
};

export interface KnowledgeInternalOpOutputs {
  'wiki.applyIndex': { applied: true };
  'wiki.teamView': TeamView;
  'graph.resend': { pages: number };
  'wiki.moveCheck': MoveCheck;
  'wiki.moveIn': { created: boolean };
  'wiki.moveUndo': { removed: boolean };
  'wiki.moveBack': { restored: boolean };
}
