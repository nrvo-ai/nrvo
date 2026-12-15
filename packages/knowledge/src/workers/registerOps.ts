// Registers the knowledge module's ops on Workers. Call once, after configureKnowledgeWorkers.
// The Study extension ops (wiki.claims, wiki.communities, wiki.recordGate, wiki.approve) come
// only with the extensions on.

import { knowledgeWorkerExtensions } from './config.ts';
import { registerInternalOps } from './internalOps.ts';
import { registerLintOp } from './lintOp.ts';
import { registerMoveOps } from './move.ts';
import { registerStudyOps } from './studyOps.ts';
import { registerWikiOps } from './wikiOps.ts';
import { registerSearchOp } from './wikiSearch.ts';

export function registerKnowledgeWorkerOps(): void {
  registerWikiOps();
  registerLintOp();
  // Study's extension ops (and wiki.search, Study-only as on Postgres): only a variant that
  // turns the extensions on gets them.
  if (knowledgeWorkerExtensions()) {
    registerStudyOps();
    registerSearchOp();
  }
  registerInternalOps();
  registerMoveOps();
}
