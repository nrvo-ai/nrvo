// What the knowledge module on Workers needs from the app that hosts it (Study's space and team
// objects). Access, spaces, sources, documents, uploads and the team's object are the host's;
// pages, revisions, indexes, gates and approvals are the module's tables in the same object.
// Functions taking a ctx run inside the op's transaction, except objectCtx and teamView, which
// an op's `prepare` calls before it.

import type { Actor, Ctx, ObjectRef, ScopeCtx } from '@nrvo/kernel';
import type { DocAnchor, DocAnchorRef, DocumentState, SpaceInfo, TextRange } from '../hostTypes.ts';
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
  /** For an op's `prepare`: the caller, this object's database and the caller's role here. */
  objectCtx(actor: Actor): ScopeCtx;
  /** Ask the team object (RPC: `prepare` only, never inside a transaction). */
  teamView(teamId: string, q: TeamViewQuery): Promise<TeamView>;
  /**
   * Run read op `name` as `actor` in the object its input names (`prepare` only): a space op
   * reaching a page another object holds (the team wiki's, or another space's).
   */
  readElsewhere(actor: Actor, name: 'wiki.get', input: object): Promise<unknown>;
  /**
   * Run internal op `name` as the system in another wiki object of this team (`prepare` only):
   * wiki.move asking its destination. A space the team does not hold answers not_found; the
   * op's error is thrown with its code.
   */
  wikiSystem(to: ObjectRef, name: string, input: object): Promise<unknown>;
  /**
   * Have internal op `name` run as the system in another wiki object of this team, through this
   * object's outbox (in the transaction; delivered after commit, retried until it lands).
   */
  sendWiki(ctx: Ctx, to: ObjectRef, name: string, input: object): Promise<void>;
  /** Send an index message to the team object through this object's outbox (in the transaction). */
  sendToTeam(ctx: Ctx, message: IndexMessage): Promise<void>;
  /**
   * The error wiki.createUpload and body uploads (bodyUploadId, appendUploadId) answer: the
   * module keeps no uploads on Workers yet (Study: unavailable, as on Postgres Study).
   */
  uploadsUnavailable(): Error;

  // ── Sources a page cites by time range (AutoLogger: sessions; Study: recordings). Without
  // them every source citation is an unknown source, as when none exists.
  /** Access to a source a recap is tied to (sessionId): its space; without it, not_found. */
  requireSource?(
    ctx: ScopeCtx,
    sourceId: string,
    need: 'read' | 'write',
  ): Promise<{ showId: string }>;
  /** The audio end of each readable source of the team (null: not measured); others absent. */
  sourceEnds?(ctx: ScopeCtx, teamId: string, ids: string[]): Promise<Map<string, number | null>>;
  /** `CODE-N` short refs → source id over the team's readable sources (null: shared). */
  sourceRefs?(ctx: ScopeCtx, teamId: string): Promise<Map<string, string | null>>;
  /** The words said in each range, lower-cased, keyed by range `i`; may throw. */
  sourceText?(ctx: ScopeCtx, teamId: string, ranges: TextRange[]): Promise<Map<number, string>>;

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
