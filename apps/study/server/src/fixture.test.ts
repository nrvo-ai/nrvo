// The Study fixture seeds the data fixture-answers.json documents, deterministically.
// No object storage in tests: the facts in answers.requiresStorage are not checked here.

import { readFileSync } from 'node:fs';
import { type Actor, executeOp } from '@nrvo/kernel-pg';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertFixtureTarget,
  expectedAnswers,
  seedFixture,
  silentWav,
} from '../scripts/fixture.ts';
import { db, schema, sqlClient } from './db.ts';
import { runMigrations } from './migrate.ts';

const answers = JSON.parse(
  readFileSync(new URL('../scripts/fixture-answers.json', import.meta.url), 'utf8'),
) as Record<string, any>; // biome-ignore lint/suspicious/noExplicitAny: JSON facts

async function ensureDatabase(): Promise<void> {
  const url = new URL(process.env.STUDY_DATABASE_URL!);
  const name = url.pathname.slice(1);
  url.pathname = '/postgres';
  const admin = postgres(url.toString(), { max: 1, onnotice: () => {} });
  try {
    const [row] = await admin`select 1 from pg_database where datname = ${name}`;
    if (!row) await admin.unsafe(`create database "${name.replace(/"/g, '')}"`);
  } finally {
    await admin.end();
  }
}

async function reset(): Promise<void> {
  await db.execute(
    sql`truncate kernel.users, kernel.teams, kernel.jobs, kernel.changes, study.spaces, documents.doc_sources, documents.documents, documents.doc_snapshots, documents.feed_items, knowledge.wiki_pages, transcripts.stt_runs, transcripts.transcript_edits, transcripts.transcript_turns, transcripts.transcript_spans, transcripts.speakers, transcripts.session_speakers, media.audio_segments restart identity cascade`,
  );
}

// biome-ignore lint/suspicious/noExplicitAny: helper over every op's output
async function facts(): Promise<Record<string, any>> {
  const [u] = await db.select().from(schema.users);
  const actor: Actor = {
    user: { id: u!.id, email: u!.email, name: u!.name, isSuperadmin: false, status: 'active' },
    via: 'web',
    clientName: null,
    tokenId: null,
    device: null,
  };
  // biome-ignore lint/suspicious/noExplicitAny: helper over every op's output
  const call = (op: string, input: unknown): Promise<any> =>
    executeOp(op as never, input, actor, 'web');
  const [space] = await call('spaces.list', {});
  const me = await call('me.get', {});
  const sources = (await call('sources.list', { spaceId: space.id })).sources;
  const docs = (await call('documents.list', { spaceId: space.id, status: 'approved' })).documents;
  const snaps = await db.select().from(schema.docSnapshots);
  const [rec] = await call('recordings.list', { spaceId: space.id });
  const turns = await call('recordings.transcriptTurns', { recordingId: rec.id });
  const pages = (await call('wiki.list', { showId: space.id })).pages;
  const claims = await call('wiki.claims', { showId: space.id, limit: 100 });
  const retries = docs.find((d: { title: string }) => d.title.endsWith('retries'));
  const retriesClaims = await call('wiki.claims', {
    showId: space.id,
    documentId: retries.id,
    limit: 100,
  });
  const byKind: Record<string, number> = {};
  for (const p of pages) byKind[p.kind] = (byKind[p.kind] ?? 0) + 1;
  const at120 = turns.find((t: { startSec: number }) => t.startSec === 120);
  return {
    embeddings: 'off',
    ownerEmail: u!.email,
    spaceCode: space.code,
    spaceInPersonalTeam: space.teamId === me.personalTeamId,
    topicHubs: space.topicMap,
    allowlistEntries: sources.length,
    primaryDomains: sources
      .filter((s: { kind: string; trust: string }) => s.kind === 'domain' && s.trust === 'primary')
      .map((s: { value: string }) => s.value),
    documentsApproved: docs.length,
    documentTitles: docs.map((d: { title: string }) => d.title).sort(),
    documentsWithSnapshot: snaps.filter((s) => s.text).length,
    recordings: (await call('recordings.list', { spaceId: space.id })).length,
    recordingTitle: rec.title,
    recordingTranscriptLines: turns.length,
    recordingTranscriptDurationSec: turns.at(-1).endSec,
    lineAtRecording_120s: at120.words.map((w: { w: string }) => w.w).join(' '),
    recordingAudioSec: (await db.select().from(schema.audioSegments))[0]!.durationSec,
    wikiPages: pages.length,
    wikiPagesByKind: byKind,
    claimPages: new Set(claims.claims.map((c: { pageId: string }) => c.pageId)).size,
    claimsInSpace: claims.claims.length,
    claimsCitingDocumentRetries: retriesClaims.claims.length,
    themePage: pages.find((p: { kind: string }) => p.kind === 'theme').title,
    skillPage: pages.find((p: { kind: string }) => p.kind === 'skill').title,
    lint: await call('wiki.lint', { showId: space.id }),
  };
}

beforeAll(async () => {
  await ensureDatabase();
  await runMigrations();
});
afterAll(async () => {
  await sqlClient.end();
});

describe('fixture', () => {
  it('seeds the documented answers', async () => {
    await reset();
    await seedFixture();
    expect(answers).toEqual(expectedAnswers());
    const got = await facts();
    for (const k of Object.keys(answers)) {
      if (k === 'requiresStorage' || answers.requiresStorage.includes(k)) continue;
      if (k === 'documentTitles') expect(got[k], k).toEqual(answers[k]);
      else if (k === 'topicHubs') expect([...got[k]].sort(), k).toEqual([...answers[k]].sort());
      else expect(got[k], k).toEqual(answers[k]);
    }
    // Citations resolve and pages follow their layouts; only the skill's gates are open (no
    // agent has run its evals).
    expect(got.lint.counts).toMatchObject({ badCitations: 0, unresolvedLinks: 0, layout: 0 });
    expect(got.lint.study.counts).toMatchObject({
      docCitations: 9,
      docCitationIssues: 0,
      claims: 9,
      claimIssues: 0,
      longQuotes: 0,
    });
    expect(got.lint.study.skills[0].issues.map((x: { gate: string }) => x.gate)).not.toContain(
      'cost',
    );
  });

  it('is deterministic: two seeds into fresh databases give equal values', async () => {
    await reset();
    await seedFixture();
    const { lint: _l1, ...first } = await facts();
    await reset();
    await seedFixture();
    const { lint: _l2, ...second } = await facts();
    expect(second).toEqual(first);
  });

  it('writes valid silent WAVs of at most 30 s', () => {
    const wav = silentWav(2);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(8000);
    expect(wav.length).toBe(44 + 16000);
    expect(wav.subarray(44).every((b) => b === 128)).toBe(true);
  });
});

describe('assertFixtureTarget', () => {
  const ok = { STUDY_DATABASE_URL: 'postgres://u:p@localhost:5432/wt_agent_1' };
  it('allows wt_ and nrvo_fixture_ databases and wt-/nrvo-fixture- buckets', () => {
    expect(() => assertFixtureTarget(ok)).not.toThrow();
    expect(() =>
      assertFixtureTarget({
        STUDY_DATABASE_URL: 'postgres://u@h/nrvo_fixture_x',
        S3_BUCKET: 'wt-agent-1',
      }),
    ).not.toThrow();
    expect(() => assertFixtureTarget({ ...ok, S3_BUCKET: 'nrvo-fixture-x' })).not.toThrow();
  });
  it('refuses unset, user databases and other buckets', () => {
    expect(() => assertFixtureTarget({})).toThrow(/not set/);
    for (const n of ['autologger', 'study', 'autologger_test'])
      expect(() => assertFixtureTarget({ STUDY_DATABASE_URL: `postgres://u@h/${n}` })).toThrow(n);
    expect(() => assertFixtureTarget({ ...ok, S3_BUCKET: 'autologger' })).toThrow(/bucket/);
  });
});
