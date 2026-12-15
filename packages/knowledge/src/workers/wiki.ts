// Layers, access, names and page reads of the knowledge module on Workers (the Postgres module's
// ../wiki.ts). A layer is a space's wiki (showId set) or its team's shared wiki (showId null);
// each lives in its own object, so an op only ever touches the layer its object holds, and what
// it needs of the team comes from a TeamView fetched in `prepare`.

import { badRequest, type ScopeCtx } from '@nrvo/kernel';
import { knowledgeWorkerHost } from './config.ts';

export interface Layer {
  showId: string | null;
  teamId: string;
}

/** The object an op on this wiki runs in: the space's, or the team's. */
export function layerHome(scope: { showId?: string | null; teamId?: string | null }) {
  if (scope.showId) return { kind: 'space', id: scope.showId };
  if (scope.teamId) return { kind: 'team', id: scope.teamId };
  throw badRequest('Give showId or teamId.');
}

/**
 * Check access to a wiki given as { showId } or { teamId } and return its layer. A space wiki
 * needs space access; the team wiki is read and written by every team member.
 */
export async function requireLayer(
  ctx: ScopeCtx,
  scope: { showId?: string | null; teamId?: string | null },
  need: 'read' | 'write',
): Promise<Layer> {
  const host = knowledgeWorkerHost();
  if (scope.showId) {
    const { teamId } = await host.requireSpace(ctx, scope.showId, need);
    return { showId: scope.showId, teamId };
  }
  if (!scope.teamId) throw badRequest('Give showId or teamId.');
  await host.requireTeamMember(ctx, scope.teamId);
  return { showId: null, teamId: scope.teamId };
}
