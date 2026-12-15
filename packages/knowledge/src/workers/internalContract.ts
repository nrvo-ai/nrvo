// Inputs and outputs of the knowledge module's internal ops on Workers: what crosses between a
// team's objects for the wiki (system only, never on the web or MCP).

import { z } from 'zod';
import type { TeamView } from './view.ts';

const Id = z.string().min(1).max(200);

export const knowledgeInternalOpInputs = {
  /** A space's index message, applied in the team object (its outbox delivers it). */
  'wiki.applyIndex': z.object({ teamId: Id, message: z.object({ kind: z.string() }).loose() }),
  /** What a space op needs of its team (TeamViewQuery), read in the team object. */
  'wiki.teamView': z.object({ teamId: Id, query: z.object({}).loose() }),
  /** Re-send a space's whole wiki to its team's index (rebuilds it). */
  'graph.resend': z.object({ spaceId: Id }),
};

export interface KnowledgeInternalOpOutputs {
  'wiki.applyIndex': { applied: true };
  'wiki.teamView': TeamView;
  'graph.resend': { pages: number };
}
