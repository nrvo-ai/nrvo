// AutoLogger leaves the knowledge module's Study extensions off: Study syntax on an AutoLogger page
// is plain text and plain links, exactly as before they existed, and the extension tables stay
// empty. (The Study behaviour is tested in packages/knowledge against a fake course variant.)

import { listOps } from '@nrvo/kernel-pg';
import {
  knowledgeExtensions,
  knowledgeOpInputs,
  knowledgeOpInputsFor,
  WIKI_KINDS,
} from '@nrvo/knowledge';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db, schema } from '../db/client.ts';
import { call, resetDb, setupDb, studio } from './harness.ts';

beforeAll(setupDb);
beforeEach(resetDb);

describe('knowledge Study extensions are off in AutoLogger', () => {
  it('registers no Study op and keeps its kinds and op inputs', () => {
    expect(knowledgeExtensions()).toBeNull();
    expect(knowledgeOpInputsFor(WIKI_KINDS)).toBe(knowledgeOpInputs);
    const names = listOps().map((o) => o.name);
    for (const n of ['wiki.recordGate', 'wiki.approve', 'knowledge.export', 'wiki.claims'])
      expect(names).not.toContain(n);
    // wiki.list's `hub` (topic-hub lines) is in a variant's catalog only.
    expect(Object.keys(knowledgeOpInputs['wiki.list'].shape)).not.toContain('hub');
    // wiki.get's `claims` is in a variant's catalog only.
    expect(Object.keys(knowledgeOpInputs['wiki.get'].shape)).not.toContain('claims');
    const lint = listOps().find((o) => o.name === 'wiki.lint')!;
    expect(lint.description).not.toContain('study');
  });

  it('lints a page with Study syntax as before: no study part, fragment links stay unresolved', async () => {
    const { owner, show } = await studio();
    const body = [
      '## Summary',
      'See [the docs](@doc:doc_1#"retry with backoff") and [[Retries#claim-2]].',
      '## Claims',
      '- Retry — status: consensus; checked: 2026-11-02; [x](@doc:doc_1#"retry")',
    ].join('\n');
    const page = await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'topic',
      title: 'Retries',
      bodyMd: body,
    });
    const lint = await call(owner, 'wiki.lint', { showId: show.id });
    expect('study' in lint).toBe(false);
    expect(lint.unresolved).toEqual([
      { pageId: page.id, title: 'Retries', kind: 'topic', targets: ['Retries#claim-2'] },
    ]);
    expect(lint.counts.citations).toBe(0);
    expect(await db.select().from(schema.wikiDocCitations)).toEqual([]);
    expect(await db.select().from(schema.wikiClaims)).toEqual([]);
  });
});
