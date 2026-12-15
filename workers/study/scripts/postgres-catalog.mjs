// Writes src/__snapshots__/postgres-catalog.json: Postgres Study's catalog for the ops this
// Worker ports (name, kind, surfaces, description and the input's JSON schema). The Worker's
// src/catalog.test.ts checks its own ops against it. Run it when Postgres Study's ops change:
//   node workers/study/scripts/postgres-catalog.mjs
// Importing Study's ops opens no database connection (postgres.js connects on first query).

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** The ops this Worker runs: Postgres Study's own and the documents and knowledge modules'. */
export const PORTED_OPS = [
  'me.get',
  'teams.list',
  'spaces.list',
  'spaces.get',
  'spaces.create',
  'spaces.update',
  'spaces.proposeSource',
  'spaces.resolveProposal',
  'tokens.list',
  'tokens.create',
  'tokens.revoke',
  'changes.list',
  'changes.revert',
  'jobs.list',
  'documents.propose',
  'documents.approve',
  'documents.refetch',
  'documents.note',
  'documents.reject',
  'documents.withdraw',
  'documents.list',
  'documents.read',
  'documents.locate',
  'documents.find',
  'documents.diff',
  'sources.list',
  'sources.poll',
  'sources.save',
  'wiki.list',
  'wiki.get',
  'wiki.lint',
  'wiki.claims',
  'wiki.communities',
  'wiki.recordGate',
  'wiki.approve',
  'wiki.search',
  'wiki.move',
  'wiki.createUpload',
  'wiki.upsert',
  'wiki.patch',
  'wiki.delete',
  'wiki.revisions',
  'wiki.restore',
  'wiki.merge',
];

const here = dirname(fileURLToPath(import.meta.url));
const server = join(here, '../../../apps/study/server/src');
process.env.STUDY_DATABASE_URL ??= 'postgres://catalog@127.0.0.1:1/none';

await import(join(server, 'ops/index.ts'));
// biome-ignore lint/style/noRestrictedImports: a Node script reading Postgres Study's catalog, not Worker code
const { listOps } = await import('@nrvo/kernel-pg');
const { studyOpInputs } = await import(join(server, 'contract.ts'));

const ops = new Map(listOps().map((op) => [op.name, op]));
const catalog = PORTED_OPS.map((name) => {
  const op = ops.get(name);
  if (!op) throw new Error(`Postgres Study has no op ${name}`);
  return {
    name,
    kind: op.kind,
    surfaces: [...op.surfaces],
    description: op.description,
    input: z.toJSONSchema(studyOpInputs[name], { io: 'input' }),
  };
});
const out = join(here, '../src/__snapshots__/postgres-catalog.json');
writeFileSync(out, `${JSON.stringify(catalog, null, 2)}\n`);
console.log(`wrote ${catalog.length} ops to ${out}`);
process.exit(0);
