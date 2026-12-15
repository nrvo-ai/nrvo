// Registers the knowledge module's ops on Workers. Call once, after configureKnowledgeWorkers.

import { registerWikiOps } from './wikiOps.ts';

export function registerKnowledgeWorkerOps(): void {
  registerWikiOps();
}
