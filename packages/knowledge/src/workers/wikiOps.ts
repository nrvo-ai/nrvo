// The wiki.* ops on Workers: the Postgres module's ops (../ops/wiki.ts), same names, inputs,
// outputs and descriptions, run in the object that holds the wiki (a space's or the team's).
// Registered by registerKnowledgeWorkerOps() after configureKnowledgeWorkers (descriptions come
// from the variant's configuration).

import { defineOp } from '@nrvo/kernel';
import { opDescription } from './config.ts';
import { layerHome, requireLayer } from './wiki.ts';

export function registerWikiOps(): void {
  defineOp({
    name: 'wiki.list',
    description: opDescription('wiki.list', 'Wiki pages of a show or of the team wiki.'),
    kind: 'read',
    surfaces: ['web', 'mcp'],
    home: (input) => layerHome(input),
    async run(ctx, input) {
      await requireLayer(ctx, input, 'read');
      return { pages: [], total: 0, nextOffset: null };
    },
  });
}
