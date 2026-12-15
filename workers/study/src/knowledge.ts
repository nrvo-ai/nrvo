// Study as the host of the knowledge module on Workers (@nrvo/knowledge/workers): space and team
// access, the space's record, the team object (its index and view) and, for Study's extensions,
// the documents of the same space object. Study's page kinds, layouts, extensions and op
// descriptions are Postgres Study's (apps/study/server/src/hosts.ts STUDY_KNOWLEDGE_CONFIG).

import { enqueue } from '@nrvo/host';
import { type ChangeEntity, registerChangeEntity } from '@nrvo/kernel';
import { SKILL_SECTIONS } from '@nrvo/knowledge/contract';
import {
  configureKnowledgeWorkers,
  knowledgeChangeEntities,
  registerKnowledgeWorkerOps,
} from '@nrvo/knowledge/workers';
import { STUDY_KINDS } from '@nrvo/study-server/contract';
import { STUDY_WIKI_DESCRIPTIONS } from '@nrvo/study-server/knowledgeDescriptions';
import { eq } from 'drizzle-orm';
import { currentObject } from './objects/current.ts';
import { teamObject } from './objects/stubs.ts';
import { spaces } from './schema/space.ts';
import { requireSpace, requireTeamWiki } from './scopes.ts';

/** Study's knowledge configuration, as Postgres Study's. */
export const STUDY_KNOWLEDGE_CONFIG = {
  scopes: { team: 'team', space: 'space', source: 'recording' },
  labels: { space: 'space', source: 'recording' },
  kinds: STUDY_KINDS,
  layout: {
    practice: ['Summary', 'Claims'],
    pattern: ['Summary', 'Claims'],
    risk: ['Summary', 'Claims'],
    theme: ['Summary', 'Key claims', 'Disagreements', 'Gaps', 'Pages'],
    skill: SKILL_SECTIONS,
    agent: SKILL_SECTIONS,
  },
  extensions: {
    docCitations: true,
    claimKinds: ['practice', 'pattern', 'risk'],
    skillKinds: { skill: 'skill', agent: 'agent' },
    themeKind: 'theme',
    sourceKind: 'source',
  },
  descriptions: STUDY_WIKI_DESCRIPTIONS,
  // Source pages describe recordings and their transcripts on purpose (#476).
  toolWords: false,
} as const;

configureKnowledgeWorkers(
  {
    async requireSpace(ctx, spaceId, need) {
      const { space } = await requireSpace(ctx, spaceId, need);
      return { teamId: space.teamId };
    },
    requireTeamMember: (ctx, teamId) => requireTeamWiki(ctx, teamId),
    async space(ctx, spaceId) {
      const [s] = await ctx.db.select().from(spaces).where(eq(spaces.id, spaceId));
      return s
        ? {
            id: s.id,
            name: s.name,
            code: s.code,
            pluginName: s.exportPluginName,
            pluginLicense: s.exportLicense,
            pluginAuthor: s.exportAuthor,
            pluginRepo: s.exportRepo,
          }
        : null;
    },
    async teamOf(ctx) {
      const self = currentObject().self;
      if (self?.kind === 'team') return self.id;
      const [s] = await ctx.db.select({ teamId: spaces.teamId }).from(spaces).limit(1);
      if (!s) throw new Error('This space object holds no space.');
      return s.teamId;
    },
    teamView: (teamId, q) => teamObject(currentObject().env, teamId).wikiView(q),
    async sendToTeam(ctx, message) {
      await enqueue(ctx.db, { kind: message.kind, payload: message });
    },
  },
  STUDY_KNOWLEDGE_CONFIG,
);

registerKnowledgeWorkerOps();
for (const [name, def] of Object.entries(knowledgeChangeEntities))
  registerChangeEntity(name as ChangeEntity, def);
