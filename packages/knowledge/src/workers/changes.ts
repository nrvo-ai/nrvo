// The module's change-log entities on Workers, for the app to register:
// `for (const [name, def] of Object.entries(knowledgeChangeEntities)) registerChangeEntity(name, def)`.
// Filled as the write ops are ported (wiki_page: soft delete, reindex and the team index).

import type { ChangeEntityDef } from '@nrvo/kernel';

export const knowledgeChangeEntities: Partial<
  Record<'wiki_page' | 'wiki_gate_result' | 'wiki_approval', ChangeEntityDef>
> = {};
