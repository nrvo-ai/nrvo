// Opt-in live smoke test (not in CI): fetch a few real public pages and one feed through the
// module's real fetch → extract path into a SCRATCH database, and print what came out.
//
//   node packages/documents/scripts/smoke.ts postgres://…/scratch_db
//
// Uses only the documents tables (applies the module's migrations), the system resolver and the
// default public-address rule. About 6 requests in all (3 robots.txt, 2 pages, 1 feed).

import { configureKernel, newId } from '@nrvo/kernel-pg';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { configureDocuments } from '../src/config.ts';
import { documentOpInputs } from '../src/contract/ops.ts';
import { runDocFetch, runFeedPoll } from '../src/jobs.ts';
import { migrateDocuments } from '../src/migrate.ts';
import * as schema from '../src/schema.ts';

const url = process.argv[2];
if (!url) {
  console.error('usage: node scripts/smoke.ts <scratch database url>');
  process.exit(2);
}
const sqlClient = postgres(url, { max: 2, onnotice: () => {} });
await migrateDocuments(sqlClient);
const db = drizzle(sqlClient, { schema, casing: 'snake_case' });
configureKernel({ db: db as never, sqlClient, opInputs: documentOpInputs });
configureDocuments({
  requireSpace: async () => ({ teamId: 'team_smoke' }),
  publish: () => {},
  notify: () => {},
  enqueue: async (_db, job) => console.log('  (would queue)', job.kind, job.payload),
  hasActiveDocumentJob: async () => false,
  hasActiveFeedPoll: async () => false,
  storageKey: (s, d, n, e) => `smoke/${s}/${d}/${n}.${e}`,
});

const space = { spaceId: `spc_smoke_${Date.now()}`, teamId: 'team_smoke' };
await db.insert(schema.docSources).values([
  { id: newId('dsr'), ...space, kind: 'domain', value: 'anthropic.com', trust: 'primary' },
  { id: newId('dsr'), ...space, kind: 'domain', value: 'arxiv.org', trust: 'reputable' },
]);
const feedId = newId('dsr');
await db.insert(schema.docSources).values({
  id: feedId,
  ...space,
  kind: 'arxiv_query',
  value: 'cat:cs.CR AND abs:"prompt injection"',
  trust: 'community', // items are only proposed: nothing further is fetched
});

const pages = [
  'https://www.anthropic.com/engineering/building-effective-agents',
  'https://arxiv.org/abs/2310.06770',
];
for (const page of pages) {
  const id = newId('doc');
  await db
    .insert(schema.documents)
    .values({ id, ...space, url: page, status: 'approved', proposedVia: 'smoke' });
  const t0 = Date.now();
  try {
    console.log(`\n${page}\n  ${await runDocFetch({ documentId: id })} (${Date.now() - t0} ms)`);
    const [snap] =
      await sqlClient`select final_url, content_type, title, licence, length(text) as chars from documents.doc_snapshots where document_id = ${id}`;
    console.log(
      `  final ${snap?.final_url} · ${snap?.content_type} · "${snap?.title}" · ${snap?.chars} chars · licence ${snap?.licence ?? '-'}`,
    );
    const secs =
      await sqlClient`select s.path, s.heading, s.page, length(s.text) as n from documents.doc_sections s join documents.doc_snapshots p on p.id = s.snapshot_id where p.document_id = ${id} order by s.ordinal`;
    for (const s of secs.slice(0, 12))
      console.log(`  ${s.path.padEnd(6)} ${String(s.n).padStart(6)}  ${s.heading.slice(0, 70)}`);
    if (secs.length > 12) console.log(`  … ${secs.length - 12} more sections`);
  } catch (e) {
    console.log(`\n${page}\n  FAILED: ${(e as Error).message}`);
  }
}

try {
  console.log(`\narXiv query feed\n  ${await runFeedPoll({ sourceId: feedId })}`);
  const items =
    await sqlClient`select url, title from documents.feed_items where source_id = ${feedId} limit 5`;
  for (const i of items) console.log(`  ${i.url}  ${String(i.title).slice(0, 60)}`);
} catch (e) {
  console.log(`\narXiv query feed\n  FAILED: ${(e as Error).message}`);
}
await sqlClient.end();
