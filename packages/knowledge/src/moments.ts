// What the knowledge module gives the variant's moment search (AutoLogger: moments.search,
// moments.highlights): the scope's graph with every citation as a moment. The variant ranks and
// merges these with its own moments (topics, events, transcript lines); the helpers it needs to
// tag and fold them (nameMatcher, resolveEntities, mergeSameRange) come from graph.ts.

import type { Ctx } from '@nrvo/kernel-pg';
import { type Knowledge, loadKnowledge } from './graph.ts';

export interface MomentProvider {
  /**
   * The graph of a space ({ showId }) or a team ({ teamId }): pages, names, link resolution and
   * `citations` — one moment (rank 0) per citation, described by its sentence or list item and
   * tagged with the pages it is about. Checks read access; missing access answers not_found.
   */
  load(ctx: Ctx, scope: { showId?: string; teamId?: string }): Promise<Knowledge>;
}

export const citationMoments: MomentProvider = { load: loadKnowledge };
