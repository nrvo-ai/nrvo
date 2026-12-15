// The AutoLogger fixture for agent dev stacks: one team, one show and three sessions with
// deterministic content, so an agent can test against fixed data and check its results against
// fixture-answers.json (every value in it is true of a freshly seeded database).
//
//   node scripts/fixture.ts            seed the database in DATABASE_URL (and S3_* when set)
//   node scripts/fixture.ts --answers  print the expected answers as JSON
//
// Seeds through executeOp (as Study's seed.ts does). Nothing is random: transcript text comes from
// a fixed word list walked by a seeded counter. Audio is a short silent WAV per session (at most
// 30 s, written in pure Node) and is uploaded only when object storage is configured.

import { type Actor, executeOp, newId } from '@nrvo/kernel-pg';
import { storageAvailable } from '@nrvo/kernel-pg/storage';
import { eq } from 'drizzle-orm';

export const OWNER_EMAIL = 'fixture-owner@example.com';
export const TEAM_NAME = 'Fixture Team';
export const SHOW_NAME = 'Fixture Show';
export const SHOW_CODE = 'FIX';
export const CATEGORIES = [
  { name: 'Joke', color: '#e11d48' },
  { name: 'Guest', color: '#2563eb' },
  { name: 'Ad read', color: '#16a34a' },
];
export const TRANSCRIPT_RULE = { find: 'fixture-mishearing', replace: 'fixture' };
const LINE_SEC = 10;

interface SessionSpec {
  key: 'A' | 'B' | 'C';
  title: string;
  episode: string;
  episodeDate: string;
  /** Transcript length in seconds (its lines are LINE_SEC long). */
  durationSec: number;
  /** Length of the silent audio segment (R2: short; the transcript sets the session length). */
  audioSec: number;
  eventSecs: number[];
  topics: { startSec: number; durationSec: number; title: string; summary: string }[];
  seed: number;
}

export const SESSIONS: SessionSpec[] = [
  {
    key: 'A',
    title: 'Fixture Session A',
    episode: '1',
    episodeDate: '2026-01-05',
    durationSec: 300,
    audioSec: 20,
    eventSecs: [30, 90, 150, 240],
    topics: [
      {
        startSec: 0,
        durationSec: 150,
        title: 'Opening remarks',
        summary: 'The hosts open the show.',
      },
      {
        startSec: 150,
        durationSec: 150,
        title: 'Main segment',
        summary: 'The guest answers questions.',
      },
    ],
    seed: 11,
  },
  {
    key: 'B',
    title: 'Fixture Session B',
    episode: '2',
    episodeDate: '2026-01-12',
    durationSec: 300,
    audioSec: 25,
    eventSecs: [20, 100, 180, 260],
    topics: [
      { startSec: 0, durationSec: 120, title: 'News round-up', summary: 'The week in review.' },
      {
        startSec: 120,
        durationSec: 180,
        title: 'Listener mail',
        summary: 'Questions from listeners.',
      },
    ],
    seed: 23,
  },
  {
    key: 'C',
    title: 'Fixture Session C',
    episode: '3',
    episodeDate: '2026-01-19',
    durationSec: 3600,
    audioSec: 30,
    eventSecs: [600, 1200, 1800, 3000],
    topics: [
      { startSec: 0, durationSec: 1800, title: 'First half', summary: 'The long first half.' },
      { startSec: 1800, durationSec: 1800, title: 'Second half', summary: 'The long second half.' },
    ],
    seed: 37,
  },
];

const WORDS = (
  'alpha river lantern copper meadow signal harbor velvet orbit pebble window thunder ' +
  'garden marble compass ribbon canyon ember falcon glacier hollow island jungle kettle ' +
  'lagoon monsoon nectar oyster prairie quartz raven summit tundra umber valley willow ' +
  'yonder zephyr anchor beacon cinder dune'
).split(' ');
export const SPEAKERS = ['Host', 'Guest'];

/**
 * Seeded counter (LCG constants of glibc, modulo 2^31): same seed, same numbers. The product exceeds
 * 2^53 and rounds as an IEEE double, which is deterministic on every engine; the answers files
 * depend on these exact values, so do not "fix" it.
 */
function counter(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s;
  };
}

/** The transcript lines of a session: one LINE_SEC line per slot, eight words each. */
export function transcriptLines(spec: Pick<SessionSpec, 'durationSec' | 'seed'>) {
  const next = counter(spec.seed);
  const lines: { startSec: number; endSec: number; speaker: string; text: string }[] = [];
  for (let at = 0; at < spec.durationSec; at += LINE_SEC) {
    const words = Array.from({ length: 8 }, () => WORDS[next() % WORDS.length]!);
    const text = `${words.join(' ')}.`.replace(/^./, (c) => c.toUpperCase());
    lines.push({
      startSec: at,
      endSec: at + LINE_SEC,
      speaker: SPEAKERS[(at / LINE_SEC) % 2]!,
      text,
    });
  }
  return lines;
}

/** A silent mono 8-bit PCM WAV of `sec` seconds (8-bit PCM silence is the byte 128). */
export function silentWav(sec: number, rate = 8000): Buffer {
  const samples = Math.round(sec * rate);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + samples, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate, 28); // byte rate: 1 byte per sample
  header.writeUInt16LE(1, 32); // block align
  header.writeUInt16LE(8, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(samples, 40);
  return Buffer.concat([header, Buffer.alloc(samples, 128)]);
}

const lineAt = (key: SessionSpec['key'], sec: number) => {
  const spec = SESSIONS.find((s) => s.key === key)!;
  return transcriptLines(spec).find((l) => l.startSec === sec)!.text;
};

/** Wiki pages of the show: their titles, kinds and which sessions they cite (ranges in seconds). */
export const WIKI_PAGES = [
  {
    title: 'Fixture Topic Alpha',
    kind: 'topic' as const,
    cites: [
      { session: 'A', startSec: 30, endSec: 60 },
      { session: 'B', startSec: 100, endSec: 130 },
    ],
  },
  {
    title: 'Fixture Person Dana',
    kind: 'person' as const,
    cites: [{ session: 'A', startSec: 150, endSec: 180 }],
  },
  {
    title: 'Fixture Topic Long Talk',
    kind: 'topic' as const,
    cites: [{ session: 'C', startSec: 1800, endSec: 1860 }],
  },
];

/** The facts the fixture establishes, as fixture-answers.json holds them. */
export function expectedAnswers(): Record<string, unknown> {
  const by = (f: (s: SessionSpec) => unknown) =>
    Object.fromEntries(SESSIONS.map((s) => [s.key, f(s)]));
  const lines = (s: SessionSpec) => transcriptLines(s).length;
  const answers: Record<string, unknown> = {
    embeddings: 'off',
    ownerEmail: OWNER_EMAIL,
    teamName: TEAM_NAME,
    showName: SHOW_NAME,
    categoriesInShow: CATEGORIES.length,
    categoryNames: CATEGORIES.map((c) => c.name),
    transcriptRulesInShow: 1,
    sessionsInShow: SESSIONS.length,
    sessionTitles: SESSIONS.map((s) => s.title),
    eventsInSessionA: 4,
    eventsInSessionB: 4,
    eventsInSessionC: 4,
    topicsInSessionA: 2,
    topicsInSessionB: 2,
    topicsInSessionC: 2,
    dashboardsInSessionA: 1,
    dashboardsInSessionB: 1,
    dashboardsInSessionC: 1,
    transcriptLinesBySession: by(lines),
    transcriptDurationSecBySession: by((s) => s.durationSec),
    lineAtSessionA_120s: lineAt('A', 120),
    lineAtSessionB_120s: lineAt('B', 120),
    lineAtSessionC_1800s: lineAt('C', 1800),
    wikiPagesInShow: WIKI_PAGES.length,
    wikiPageTitles: WIKI_PAGES.map((p) => p.title),
    wikiPagesCitingSessionA: WIKI_PAGES.filter((p) => p.cites.some((c) => c.session === 'A'))
      .length,
    audioSecBySession: by((s) => s.audioSec),
    audioSegmentsPerSession: 1,
    // Facts that exist only when the stack has object storage (the fixture seeds no audio without).
    requiresStorage: ['audioSecBySession', 'audioSegmentsPerSession'],
  };
  return answers;
}

type Run = (op: string, input: unknown) => Promise<any>; // biome-ignore lint/suspicious/noExplicitAny: ops

export async function seedFixture(): Promise<void> {
  const { db, schema } = await import('../src/db/client.ts');
  const { runMigrations } = await import('../src/db/migrate.ts');
  const { loadOps } = await import('../src/kernel.ts');
  await runMigrations();
  await loadOps();

  const [existing] = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.email, OWNER_EMAIL));
  const id = existing?.id ?? newId('usr');
  if (!existing)
    await db.insert(schema.users).values({
      id,
      email: OWNER_EMAIL,
      name: 'fixture-owner',
      status: 'active',
      isSuperadmin: false,
    });
  const actor: Actor = {
    user: { id, email: OWNER_EMAIL, name: 'fixture-owner', isSuperadmin: false, status: 'active' },
    via: 'web',
    clientName: null,
    tokenId: null,
    device: null,
  };
  const run: Run = (op, input) => executeOp(op as never, input, actor, 'web');

  const teams = (await run('teams.list', {})) as { id: string; name: string }[];
  if (teams.some((t) => t.name === TEAM_NAME)) return; // already seeded

  const team = await run('teams.create', { name: TEAM_NAME });
  const show = await run('shows.create', { teamId: team.id, name: SHOW_NAME, code: SHOW_CODE });
  await run('shows.update', { showId: show.id, transcriptRules: [TRANSCRIPT_RULE] });
  await run('categories.save', {
    showId: show.id,
    categories: CATEGORIES.map((c) => ({ ...c, kind: 'button' })),
  });

  const ids: Record<string, string> = {};
  for (const spec of SESSIONS) {
    const session = await run('sessions.create', {
      showId: show.id,
      title: spec.title,
      episode: spec.episode,
      episodeDate: spec.episodeDate,
      startTimecode: '00:00:00:00',
    });
    ids[spec.key] = session.id;
    if (storageAvailable()) await uploadAudio(run, session.id, spec);
    await run('transcript.import', {
      sessionId: session.id,
      format: 'json',
      content: JSON.stringify(transcriptLines(spec)),
      mode: 'replace',
    });
    await run('events.createMany', {
      sessionId: session.id,
      events: spec.eventSecs.map((atSec, i) => ({
        category: CATEGORIES[i % CATEGORIES.length]!.name,
        message: `Fixture event ${spec.key}${i + 1}`,
        atSec,
      })),
    });
    await run('topics.replace', { sessionId: session.id, topics: spec.topics });
    await run('dashboards.save', {
      sessionId: session.id,
      spec: {
        version: 1,
        title: `Fixture dashboard ${spec.key}`,
        widgets: [
          { id: 'notes', type: 'markdown', markdown: `Fixture notes for session ${spec.key}.` },
        ],
      },
    });
  }

  for (const [i, page] of WIKI_PAGES.entries()) {
    const next = WIKI_PAGES[(i + 1) % WIKI_PAGES.length]!;
    const body = [
      '## Summary',
      `${page.title} is a fixture page.`,
      '',
      '## Iconic moments',
      ...page.cites.map((c) => {
        const spec = SESSIONS.find((x) => x.key === c.session)!;
        const line = transcriptLines(spec).find((l) => l.startSec === c.startSec)!;
        return `- **Moment in ${c.session}** — ${line.speaker}: "${line.text}" [${c.session} ${c.startSec}s](@${ids[c.session]}:${c.startSec}-${c.endSec})`;
      }),
      '',
      '## Appearances',
      `- See also [[${next.title}]].`,
    ].join('\n');
    await run('wiki.upsert', { showId: show.id, kind: page.kind, title: page.title, bodyMd: body });
  }
}

/** One silent audio segment of a session, uploaded through the media ops (storage configured). */
async function uploadAudio(run: Run, sessionId: string, spec: SessionSpec): Promise<void> {
  const wav = silentWav(spec.audioSec);
  const up = await run('media.createUpload', {
    sessionId,
    mimeType: 'audio/wav',
    origin: 'file',
    fileName: `fixture-${spec.key}.wav`,
    sizeBytes: wav.length,
  });
  const res = await fetch(up.uploadUrl, { method: 'PUT', headers: up.headers, body: wav });
  if (!res.ok) throw new Error(`audio upload for session ${spec.key} failed: HTTP ${res.status}`);
  await run('media.completeUpload', {
    segmentId: up.segment.id,
    durationSec: spec.audioSec,
    transcribe: false,
  });
}

/**
 * The CLI seeds only throw-away stacks: the database must be named by DATABASE_URL and be a worktree
 * stack's (`wt_…`) or a fixture build's (`nrvo_fixture_…`), and an S3 bucket (when set) likewise
 * (`wt-…`, `nrvo-fixture-…`). Never the user's `autologger` / `study` databases or buckets.
 * Throws a FixtureTargetError; the CLI exits 3.
 */
export class FixtureTargetError extends Error {}
export function assertFixtureTarget(env: Record<string, string | undefined>): void {
  const url = env.DATABASE_URL?.trim();
  if (!url)
    throw new FixtureTargetError(
      'DATABASE_URL is not set: the fixture needs an explicit database.',
    );
  let name = '';
  try {
    name = decodeURIComponent(new URL(url).pathname.slice(1));
  } catch {
    throw new FixtureTargetError('DATABASE_URL is not a valid database URL.');
  }
  if (!/^(wt_|nrvo_fixture_)/.test(name))
    throw new FixtureTargetError(
      `Refusing to seed database "${name}": only wt_* and nrvo_fixture_* databases (never autologger or study).`,
    );
  const bucket = env.S3_BUCKET?.trim();
  if (bucket && !/^(wt-|nrvo-fixture-)/.test(bucket))
    throw new FixtureTargetError(
      `Refusing to use bucket "${bucket}": only wt-* and nrvo-fixture-* buckets.`,
    );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes('--answers')) {
    process.stdout.write(`${JSON.stringify(expectedAnswers(), null, 2)}\n`);
  } else {
    try {
      assertFixtureTarget(process.env);
    } catch (e) {
      if (!(e instanceof FixtureTargetError)) throw e;
      console.error(e.message);
      process.exit(3);
    }
    await seedFixture();
    const { sqlClient } = await import('../src/db/client.ts');
    await sqlClient.end();
    console.log(`fixture seeded for ${OWNER_EMAIL}`);
  }
}
