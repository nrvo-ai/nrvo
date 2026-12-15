// What the knowledge module on Workers needs from the app that hosts it (Study's space and team
// objects). Access, spaces, documents and the team's object are the host's; pages, revisions,
// indexes, gates and approvals are the module's tables in the same object. Functions taking a
// ctx run inside the op's transaction; teamView is an RPC and is called from `prepare` only.

import type { Ctx, ScopeCtx } from '@nrvo/kernel';
import type { DocAnchor, DocAnchorRef, DocumentState, SpaceInfo } from '../hostTypes.ts';
import type { IndexMessage, TeamView, TeamViewQuery } from './view.ts';

export interface KnowledgeWorkerHost {
  /** The caller's access to the space this object holds: its team (not_found / forbidden). */
  requireSpace(
    ctx: ScopeCtx,
    spaceId: string,
    need: 'read' | 'write' | 'manage',
  ): Promise<{ teamId: string }>;
  /** Every member of the team reads and writes its shared wiki (team objects). */
  requireTeamMember(ctx: ScopeCtx, teamId: string): Promise<void>;
  /** Name, code and export settings of the space this object holds. */
  space(ctx: Pick<Ctx, 'db'>, spaceId: string): Promise<SpaceInfo | null>;
  /** The team this object belongs to (a space's team, or the team object's own). */
  teamOf(ctx: Pick<Ctx, 'db'>): Promise<string>;
  /** Ask the team object (RPC: `prepare` only, never inside a transaction). */
  teamView(teamId: string, q: TeamViewQuery): Promise<TeamView>;
  /** Send an index message to the team object through this object's outbox (in the transaction). */
  sendToTeam(ctx: Ctx, message: IndexMessage): Promise<void>;

  // ── Study extensions (configureKnowledgeWorkers `extensions`)
  docAnchors?(ctx: Pick<Ctx, 'db'>, spaceId: string, refs: DocAnchorRef[]): Promise<DocAnchor[]>;
  documentStates?(
    ctx: Pick<Ctx, 'db'>,
    spaceId: string,
    ids: string[],
  ): Promise<Map<string, DocumentState>>;
  untranscribedSources?(
    ctx: Pick<Ctx, 'db'>,
    spaceId: string,
    ids: string[],
  ): Promise<Map<string, string>>;
}
