// The knowledge module against a fake host: no database, no variant. A "course" variant with
// lectures proves the module needs only its scopes, its host and its config.

import { type Actor, type Ctx, registerScopeKind } from '@nrvo/kernel-pg';
import { describe, expect, it } from 'vitest';
import { configureKnowledge, knowledgeConfig } from './config.ts';
import { layoutIssues } from './contract/knowledge.ts';
import type { KnowledgeHost } from './host.ts';
import { episodeRefIds, layerOf, requireLayer, requireSource } from './wiki.ts';

const actor = (id: string): Actor => ({
  user: { id, email: `${id}@x`, name: id, isSuperadmin: false, status: 'active' },
  via: 'web',
  clientName: null,
  tokenId: null,
  device: null,
});
const ctxOf = (id: string) => ({ actor: actor(id), db: {} }) as unknown as Ctx;

// The fake variant: team t1 (ann teaches, bob is a member) with course c1 and its lecture l1.
const members: Record<string, string[]> = { t1: ['ann', 'bob'] };
const courses: Record<string, { team: string; teacher: string }> = {
  c1: { team: 't1', teacher: 'ann' },
};
const lectures: Record<string, { course: string }> = { l1: { course: 'c1' } };
registerScopeKind<{ id: string }>('kteam', {
  label: 'Team',
  resolve: async (_ctx, id) => (members[id] ? { teamId: id, parent: null, row: { id } } : null),
  access: async (ctx, { row }) => (members[row.id]?.includes(ctx.actor.user.id) ? 'write' : null),
});
registerScopeKind<{ team: string; teacher: string }>('course', {
  label: 'Course',
  resolve: async (_ctx, id) => {
    const c = courses[id];
    return c ? { teamId: c.team, parent: { kind: 'kteam', id: c.team }, row: c } : null;
  },
  access: async (ctx, { row }) =>
    row.teacher === ctx.actor.user.id
      ? 'write'
      : members[row.team]?.includes(ctx.actor.user.id)
        ? 'read'
        : null,
});
registerScopeKind<{ course: string }>('lecture', {
  label: 'Lecture',
  resolve: async (_ctx, id) => {
    const l = lectures[id];
    const c = l && courses[l.course];
    return l && c ? { teamId: c.team, parent: { kind: 'course', id: l.course }, row: l } : null;
  },
  access: async () => 'read',
});

const calls: string[] = [];
const host = {
  spaceTeam: async (_db: unknown, id: string) => courses[id]?.team ?? null,
  lockSpace: async (_db: unknown, id: string) => Boolean(courses[id]),
  sourceRefs: async (_ctx: unknown, teamId: string) => {
    calls.push(`sourceRefs ${teamId}`);
    return new Map([['BIO-1', 'l1']]);
  },
} as unknown as KnowledgeHost;

configureKnowledge(host, {
  scopes: { team: 'kteam', space: 'course', source: 'lecture' },
  layout: { concept: ['Summary', 'Examples'] },
  labels: { space: 'course', source: 'lecture' },
});

describe('knowledge module on a fake host', () => {
  it('authorizes wikis through the variant’s scope kinds', async () => {
    expect(await requireLayer(ctxOf('bob'), { showId: 'c1' }, 'read')).toEqual({
      showId: 'c1',
      teamId: 't1',
    });
    await expect(requireLayer(ctxOf('bob'), { showId: 'c1' }, 'write')).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(requireLayer(ctxOf('eve'), { showId: 'c1' }, 'read')).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(await requireLayer(ctxOf('bob'), { teamId: 't1' }, 'write')).toEqual({
      showId: null,
      teamId: 't1',
    });
    await expect(requireLayer(ctxOf('eve'), { teamId: 't1' }, 'read')).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('finds a source’s space from its parent scope', async () => {
    expect(await requireSource(ctxOf('bob'), 'l1', 'read')).toEqual({
      showId: 'c1',
      teamId: 't1',
    });
  });

  it('asks the host for what lives outside its tables', async () => {
    expect(await layerOf(ctxOf('bob').db, { showId: 'c1', teamId: null })).toEqual({
      showId: 'c1',
      teamId: 't1',
    });
    expect(await layerOf(ctxOf('bob').db, { showId: null, teamId: 't1' })).toEqual({
      showId: null,
      teamId: 't1',
    });
    expect(await episodeRefIds(ctxOf('bob'), 't1')).toEqual(new Map([['BIO-1', 'l1']]));
    expect(calls).toEqual(['sourceRefs t1']);
  });

  it('checks page layouts against the variant’s page kinds', () => {
    const { layout } = knowledgeConfig();
    expect(layoutIssues('## Summary\nA.\n', 'concept', null, layout)).toEqual([
      'missing section "## Examples"',
    ]);
    expect(layoutIssues('## Summary\nA.\n## Examples\nB.\n', 'concept', null, layout)).toEqual([]);
    // AutoLogger's kinds mean nothing to this variant.
    expect(layoutIssues('Text.', 'person', null, layout)).toEqual([]);
  });
});
