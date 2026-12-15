// The team index: each space object feeds its team object, through its outbox, a copy of its
// pages' names, kind and link targets (wiki_index_pages, wiki_index_links). It follows every write
// and undo, survives the team object being down, and graph.resend rebuilds it.

import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { outbox, teamMembers, teams } from '@nrvo/host';
import type { Actor } from '@nrvo/kernel';
import { wikiIndexLinks, wikiIndexPages } from '@nrvo/knowledge/workers/schema';
import { asc } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { setTeamDeliveryFault } from './objects/space.ts';
import { account, call, inSpace, inTeam, jobStep, signUp, spaceObject } from './test/helpers.ts';

async function cast() {
  const ana = await signUp('ana@study.test');
  const teamId = 'team_index';
  await runInDurableObject(account(), async (obj) => {
    await obj.db.insert(teams).values({ id: teamId, name: 'Index' });
    await obj.db.insert(teamMembers).values({ teamId, userId: ana.user.id, role: 'owner' });
  });
  const space = await call(ana, 'spaces.create', { teamId, name: 'One' });
  return { ana, teamId, spaceId: space.id as string };
}

const upsert = (actor: Actor, input: object) =>
  call(actor, 'wiki.upsert', { compact: false, ...input });

const indexTitles = (teamId: string) =>
  inTeam(teamId, async (db) =>
    (await db.select().from(wikiIndexPages).orderBy(asc(wikiIndexPages.title))).map((p) => p.title),
  );

const indexLinks = (teamId: string) =>
  inTeam(teamId, async (db) =>
    (await db.select().from(wikiIndexLinks).orderBy(asc(wikiIndexLinks.targetNorm))).map(
      (l) => l.targetNorm,
    ),
  );

describe('the team index', () => {
  it('a space page reaches the team index with its names and link targets', async () => {
    const c = await cast();
    const p = await upsert(c.ana, {
      spaceId: c.spaceId,
      kind: 'concept',
      title: 'Kafka',
      aliases: ['Apache Kafka'],
      bodyMd: 'See [[Topics]] and [[Logs#claim-2]].',
    });
    const rows = await inTeam(c.teamId, (db) => db.select().from(wikiIndexPages));
    expect(rows).toEqual([
      expect.objectContaining({
        id: p.id,
        spaceId: c.spaceId,
        kind: 'concept',
        title: 'Kafka',
        titleNorm: 'kafka',
        aliases: ['Apache Kafka'],
        revision: 1,
      }),
    ]);
    expect(await indexLinks(c.teamId)).toEqual(['logs', 'topics']);
    await upsert(c.ana, {
      spaceId: c.spaceId,
      pageId: p.id,
      kind: 'concept',
      title: 'Kafka 2',
      bodyMd: '',
    });
    expect(await indexTitles(c.teamId)).toEqual(['Kafka 2']);
    expect(await indexLinks(c.teamId)).toEqual([]);
    await call(c.ana, 'wiki.delete', { pageId: p.id });
    expect(await indexTitles(c.teamId)).toEqual([]);
  });

  it('team pages are not in the index (the team object reads its own pages)', async () => {
    const c = await cast();
    await upsert(c.ana, { teamId: c.teamId, kind: 'concept', title: 'Shared', bodyMd: '' });
    expect(await indexTitles(c.teamId)).toEqual([]);
  });

  it('an undo updates the team index (the page is gone, then back)', async () => {
    const c = await cast();
    const p = await upsert(c.ana, {
      spaceId: c.spaceId,
      kind: 'concept',
      title: 'Kafka',
      bodyMd: '[[A]]',
    });
    const [create] = (await call(c.ana, 'changes.list', { spaceId: c.spaceId, limit: 10 })).filter(
      (x: { entityId: string }) => x.entityId === p.id,
    );
    const { changeId } = await call(c.ana, 'changes.revert', { changeId: create.id });
    expect(await indexTitles(c.teamId)).toEqual([]);
    await call(c.ana, 'changes.revert', { changeId });
    expect(await indexTitles(c.teamId)).toEqual(['Kafka']);
    expect(await indexLinks(c.teamId)).toEqual(['a']);
  });

  it('the team object down: the save succeeds, the index catches up on the next delivery', async () => {
    const c = await cast();
    setTeamDeliveryFault(true);
    try {
      const p = await upsert(c.ana, {
        spaceId: c.spaceId,
        kind: 'concept',
        title: 'Kafka',
        bodyMd: 'x',
      });
      expect(p).toMatchObject({ title: 'Kafka' });
      expect(await indexTitles(c.teamId)).toEqual([]);
    } finally {
      setTeamDeliveryFault(false);
    }
    // The retry is due (backoff skipped): the alarm delivers it.
    await inSpace(c.spaceId, (db) => db.update(outbox).set({ nextAt: 0 }));
    expect(await runDurableObjectAlarm(spaceObject(c.spaceId))).toBe(true);
    expect(await indexTitles(c.teamId)).toEqual(['Kafka']);
  });

  it('graph.resend rebuilds a wiped index and drops pages the space no longer has', async () => {
    const c = await cast();
    await upsert(c.ana, {
      spaceId: c.spaceId,
      kind: 'concept',
      title: 'Kafka',
      bodyMd: '[[Logs]]',
    });
    await upsert(c.ana, { spaceId: c.spaceId, kind: 'concept', title: 'Pulsar', bodyMd: '' });
    await inTeam(c.teamId, async (db) => {
      await db.delete(wikiIndexPages);
      await db.delete(wikiIndexLinks);
      await db.insert(wikiIndexPages).values({
        id: `wiki_space.${c.spaceId}.stale`,
        spaceId: c.spaceId,
        kind: 'concept',
        title: 'Stale',
        titleNorm: 'stale',
        aliases: [],
        revision: 1,
        updatedAt: new Date(),
      });
    });
    expect(await jobStep(c.spaceId, 'graph.resend', { spaceId: c.spaceId })).toEqual({ pages: 2 });
    expect(await indexTitles(c.teamId)).toEqual(['Kafka', 'Pulsar']);
    expect(await indexLinks(c.teamId)).toEqual(['logs']);
  });
});
