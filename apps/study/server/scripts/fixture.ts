// The Study fixture for agent dev stacks: one space with a primary allowlist domain, five approved
// documents with stored snapshots, one recording with a transcript and a small cited wiki, so an
// agent can test against fixed data and check its results against fixture-answers.json (every
// value in it is true of a freshly seeded database).
//
//   node scripts/fixture.ts            seed the database in STUDY_DATABASE_URL (and S3_* when set)
//   node scripts/fixture.ts --answers  print the expected answers as JSON
//
// Seeds through executeOp (as src/seed.ts does); documents, their snapshots and the recording are
// direct rows because no op stores a snapshot without fetching a URL. No embeddings are made.
// Direct document rows write no change-log entries, and the audio row points at a missing object
// when storage is off. Nothing is random. The recording's audio is a silent WAV (pure Node, at most 30 s), uploaded
// only when object storage is configured.

import { readFileSync } from 'node:fs';
import { extractPlain } from '@nrvo/documents';
import { upsertUser } from '@nrvo/host-node';
import { type Actor, executeOp, newId } from '@nrvo/kernel-pg';
import { storageAvailable } from '@nrvo/kernel-pg/storage';

export const OWNER_EMAIL = 'fixture-owner@example.com';
export const SPACE_CODE = 'FIXTURE';
export const SPACE_NAME = 'Fixture space';
export const ALLOW_DOMAIN = 'docs.fixture.example';
export const TOPIC_HUBS = ['Fixture Alpha', 'Fixture Beta'];
const CHECKED = '2026-12-01';

export const DOCS = [
  { slug: 'prompt-caching', title: 'Fixture guide to prompt caching' },
  { slug: 'retries', title: 'Fixture guide to retries' },
  { slug: 'timeouts', title: 'Fixture guide to timeouts' },
  { slug: 'logging', title: 'Fixture guide to structured logging' },
  { slug: 'secrets', title: 'Fixture guide to secrets' },
] as const;
type Slug = (typeof DOCS)[number]['slug'];

interface Claim {
  text: string;
  tags?: string;
  cites: { slug: Slug; label: string; quote: string }[];
}
interface ClaimPage {
  title: string;
  kind: 'practice' | 'pattern' | 'risk';
  hub: string;
  summary: string;
  claims: Claim[];
}

/** Quotes are exact substrings of fixture-docs/<slug>.md's text. */
export const CLAIM_PAGES: ClaimPage[] = [
  {
    title: 'Cache stable prefixes',
    kind: 'practice',
    hub: 'Fixture Alpha',
    summary: 'Keep the unchanging part of a prompt first so it can be cached.',
    claims: [
      {
        text: 'Editing a cached prefix invalidates what follows it, so changing data belongs at the end.',
        tags: 'cost, latency',
        cites: [
          {
            slug: 'prompt-caching',
            label: 'Caching guide, stable prefixes',
            quote: 'Any edit inside the cached prefix invalidates everything after it',
          },
        ],
      },
      {
        text: 'Caching helps only when the same long prefix is sent repeatedly.',
        cites: [
          {
            slug: 'prompt-caching',
            label: 'Caching guide, why cache',
            quote: 'Caching pays off only when the same long prefix is sent many times.',
          },
        ],
      },
    ],
  },
  {
    title: 'Retry with backoff',
    kind: 'practice',
    hub: 'Fixture Alpha',
    summary: 'Retries wait longer each time and spread out in time.',
    claims: [
      {
        text: 'Jitter keeps many clients from retrying at the same moment.',
        cites: [
          {
            slug: 'retries',
            label: 'Retries guide, backoff',
            quote: 'add random jitter so many clients do not retry at the same moment',
          },
        ],
      },
    ],
  },
  {
    title: 'Idempotency keys',
    kind: 'pattern',
    hub: 'Fixture Alpha',
    summary: 'A key on each state-changing request makes a retry safe.',
    claims: [
      {
        text: 'Every request that changes state should carry an idempotency key.',
        cites: [
          {
            slug: 'retries',
            label: 'Retries guide, idempotency',
            quote: 'Attach an idempotency key to every request that changes state',
          },
        ],
      },
    ],
  },
  {
    title: 'Time budgets',
    kind: 'pattern',
    hub: 'Fixture Alpha',
    summary: 'One budget per request, shared by every downstream call.',
    claims: [
      {
        text: 'A request gets one total time budget, passed down to each call.',
        cites: [
          {
            slug: 'timeouts',
            label: 'Timeouts guide, budgets',
            quote: 'Give every request a total time budget',
          },
        ],
      },
      {
        text: 'A call without an explicit timeout is a defect.',
        cites: [
          {
            slug: 'timeouts',
            label: 'Timeouts guide, defaults',
            quote: 'A missing timeout is a bug.',
          },
        ],
      },
    ],
  },
  {
    title: 'Leaked secrets',
    kind: 'risk',
    hub: 'Fixture Beta',
    summary: 'A secret that was ever exposed has to be replaced.',
    claims: [
      {
        text: 'A secret that reached a repository counts as leaked even after the commit is removed.',
        cites: [
          {
            slug: 'secrets',
            label: 'Secrets guide, storage',
            quote: 'A secret committed to a repository must be treated as leaked',
          },
        ],
      },
      {
        text: 'Secrets must stay out of log lines and error messages.',
        cites: [
          {
            slug: 'secrets',
            label: 'Secrets guide, exposure',
            quote: 'Never write a secret to a log line or an error message.',
          },
        ],
      },
    ],
  },
  {
    title: 'Unstructured logs',
    kind: 'risk',
    hub: 'Fixture Beta',
    summary: 'Free-text logs cannot be filtered or counted reliably.',
    claims: [
      {
        text: 'Log entries should be single JSON objects with fixed fields.',
        cites: [
          {
            slug: 'logging',
            label: 'Logging guide, fields',
            quote: 'Write each log entry as one JSON object',
          },
        ],
      },
    ],
  },
];

export const THEME_TITLE = 'Fixture theme: reliable calls';
export const SKILL_TITLE = 'Fixture skill: reliable calls';
export const MAIN_HUB_TITLE = SPACE_NAME;
const THEME_KEY_CLAIMS = [
  ['Cache stable prefixes', 1],
  ['Retry with backoff', 1],
  ['Idempotency keys', 1],
  ['Time budgets', 1],
  ['Leaked secrets', 1],
] as const;

export const RECORDING = { title: 'Fixture talk', durationSec: 300, audioSec: 20, seed: 53 };
const LINE_SEC = 10;

const WORDS = (
  'alpha river lantern copper meadow signal harbor velvet orbit pebble window thunder ' +
  'garden marble compass ribbon canyon ember falcon glacier hollow island jungle kettle ' +
  'lagoon monsoon nectar oyster prairie quartz raven summit tundra umber valley willow ' +
  'yonder zephyr anchor beacon cinder dune'
).split(' ');
const SPEAKERS = ['Host', 'Guest'];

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

/** The recording's transcript lines: one LINE_SEC line per slot, eight words each. */
export function transcriptLines() {
  const next = counter(RECORDING.seed);
  const lines: { startSec: number; endSec: number; speaker: string; text: string }[] = [];
  for (let at = 0; at < RECORDING.durationSec; at += LINE_SEC) {
    const words = Array.from({ length: 8 }, () => WORDS[next() % WORDS.length]!);
    lines.push({
      startSec: at,
      endSec: at + LINE_SEC,
      speaker: SPEAKERS[(at / LINE_SEC) % 2]!,
      text: `${words.join(' ')}.`.replace(/^./, (c) => c.toUpperCase()),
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

const docText = (slug: string) =>
  readFileSync(new URL(`./fixture-docs/${slug}.md`, import.meta.url), 'utf8');

/** Claims per page title, for the answers. */
const claimCount = CLAIM_PAGES.reduce((n, p) => n + p.claims.length, 0);

/** The facts the fixture establishes, as fixture-answers.json holds them. */
export function expectedAnswers(): Record<string, unknown> {
  const byKind: Record<string, number> = { hub: 1, concept: TOPIC_HUBS.length, theme: 1, skill: 1 };
  for (const p of CLAIM_PAGES) byKind[p.kind] = (byKind[p.kind] ?? 0) + 1;
  const lines = transcriptLines();
  return {
    embeddings: 'off',
    ownerEmail: OWNER_EMAIL,
    spaceCode: SPACE_CODE,
    spaceInPersonalTeam: true,
    topicHubs: TOPIC_HUBS,
    allowlistEntries: 1,
    primaryDomains: [ALLOW_DOMAIN],
    documentsApproved: DOCS.length,
    documentTitles: DOCS.map((d) => d.title).sort(),
    documentsWithSnapshot: DOCS.length,
    recordings: 1,
    recordingTitle: RECORDING.title,
    recordingTranscriptLines: lines.length,
    recordingTranscriptDurationSec: RECORDING.durationSec,
    lineAtRecording_120s: lines.find((l) => l.startSec === 120)!.text,
    recordingAudioSec: RECORDING.audioSec,
    wikiPages: Object.values(byKind).reduce((a, b) => a + b, 0),
    wikiPagesByKind: byKind,
    claimPages: CLAIM_PAGES.length,
    claimsInSpace: claimCount,
    claimsCitingDocumentRetries: CLAIM_PAGES.flatMap((p) => p.claims).filter((c) =>
      c.cites.some((x) => x.slug === 'retries'),
    ).length,
    themePage: THEME_TITLE,
    skillPage: SKILL_TITLE,
    // Facts that exist only when the stack has object storage.
    recordingAudioObjectInStorage: true,
    requiresStorage: ['recordingAudioObjectInStorage'],
  };
}

type Run = (op: string, input: unknown) => Promise<any>; // biome-ignore lint/suspicious/noExplicitAny: ops

const claimLine = (c: Claim, n: number, docIds: Record<string, string>) =>
  `- ${c.text} {#claim-${n}} — status: consensus; applies: any; checked: ${CHECKED};${
    c.tags ? ` tags: ${c.tags};` : ''
  } ${c.cites.map((x) => `[${x.label}](@doc:${docIds[x.slug]}#"${x.quote}")`).join(' ')}`;

export async function seedFixture(): Promise<void> {
  const { db, schema } = await import('../src/db.ts');
  const { runMigrations } = await import('../src/migrate.ts');
  const { createApp } = await import('../src/app.ts');
  await runMigrations();
  createApp(); // configures the host (personal team on sign-up) and the MCP endpoint
  await import('../src/ops/index.ts');

  const user = await upsertUser({ email: OWNER_EMAIL, name: 'fixture-owner' });
  const actor: Actor = {
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      isSuperadmin: user.isSuperadmin,
      status: user.status,
    },
    via: 'web',
    clientName: null,
    tokenId: null,
    device: null,
  };
  const run: Run = (op, input) => executeOp(op as never, input, actor, 'web');

  const spaces = (await run('spaces.list', {})) as { id: string; code: string }[];
  if (spaces.some((s) => s.code === SPACE_CODE)) return; // already seeded

  const space = await run('spaces.create', {
    name: SPACE_NAME,
    code: SPACE_CODE,
    kind: 'topic',
    description: 'Fixed data for testing agents: reliability practices, from five short guides.',
    topicMap: TOPIC_HUBS,
  });
  await run('sources.save', {
    spaceId: space.id,
    sources: [
      { kind: 'domain', value: ALLOW_DOMAIN, trust: 'primary', label: 'Fixture documentation' },
    ],
  });
  const { sources } = await run('sources.list', { spaceId: space.id });
  const sourceId = sources[0].id as string;

  // Documents: approved, with a stored snapshot cut into sections (as the fetch and extract jobs).
  const docIds: Record<string, string> = {};
  for (const d of DOCS) {
    const id = newId('doc');
    const snapshotId = newId('dsn');
    const url = `https://${ALLOW_DOMAIN}/${d.slug}`;
    const body = docText(d.slug);
    const x = extractPlain(body);
    const now = new Date('2026-12-01T00:00:00Z');
    docIds[d.slug] = id;
    await db.transaction(async (tx) => {
      await tx.insert(schema.documents).values({
        id,
        spaceId: space.id,
        teamId: space.teamId,
        url,
        title: d.title,
        sourceId,
        trust: 'primary',
        status: 'approved',
        proposedBy: user.id,
        proposedVia: 'web',
        decidedBy: user.id,
        decidedAt: now,
        latestSnapshotId: snapshotId,
        lastFetchedAt: now,
      });
      await tx.insert(schema.docSnapshots).values({
        id: snapshotId,
        documentId: id,
        fetchedAt: now,
        finalUrl: url,
        contentType: 'text/markdown',
        contentHash: `fixture-${d.slug}`,
        sizeBytes: Buffer.byteLength(body),
        extractedAt: now,
        extractor: x.extractor,
        title: d.title,
        text: x.text,
      });
      if (x.sections.length)
        await tx.insert(schema.docSections).values(
          x.sections.map((s, i) => ({
            id: newId('dsc'),
            snapshotId,
            ordinal: i,
            path: s.path,
            heading: s.heading,
            level: s.level,
            start: s.start,
            end: s.end,
            page: s.page,
            text: x.text.slice(s.start, s.end),
            headingPath: s.trail.join(' > '),
            docTitle: d.title,
          })),
        );
    });
  }

  await seedRecording(db, schema, space.id, user.id);

  // The wiki: main hub, two topic hubs, six claim pages, a theme and a skill.
  const upsert = (kind: string, title: string, bodyMd: string) =>
    run('wiki.upsert', { showId: space.id, kind, title, bodyMd, create: true });
  await upsert(
    'hub',
    MAIN_HUB_TITLE,
    [
      'Fixed data for testing agents.',
      '',
      '## Topics',
      '',
      ...TOPIC_HUBS.map((t) => `- [[${t}]]`),
    ].join('\n'),
  );
  for (const hub of TOPIC_HUBS) {
    const mine = CLAIM_PAGES.filter((p) => p.hub === hub);
    const section = (heading: string, kind: string) => {
      const items = mine
        .filter((p) => p.kind === kind)
        .map((p) => `- [[${p.title}]] — ${p.summary}`);
      return [`### ${heading}`, ...(items.length ? items : ['- None.']), ''];
    };
    await upsert(
      'concept',
      hub,
      [
        `Scope of ${hub}: part of the fixture's reliability topics.`,
        '',
        ...section('Practices', 'practice'),
        ...section('Patterns', 'pattern'),
        ...section('Risks', 'risk'),
        '### Decisions',
        '- None.',
        '',
        '### Sources',
        ...DOCS.map((d) => `- ${d.title}`),
      ].join('\n'),
    );
  }
  for (const p of CLAIM_PAGES)
    await upsert(
      p.kind,
      p.title,
      [
        `**Hub:** [[${p.hub}]]`,
        '',
        '## Summary',
        p.summary,
        '',
        '## Claims',
        ...p.claims.map((c, i) => claimLine(c, i + 1, docIds)),
      ].join('\n'),
    );
  await upsert(
    'theme',
    THEME_TITLE,
    [
      '## Summary',
      'Calls to other services fail, so they are cached, retried safely and bounded in time.',
      '',
      '## Key claims',
      ...THEME_KEY_CLAIMS.map(([t, n]) => `- [[${t}#claim-${n}]]`),
      '',
      '## Disagreements',
      'None.',
      '',
      '## Gaps',
      'None.',
      '',
      '## Pages',
      ...CLAIM_PAGES.slice(0, 4).map((p) => `- [[${p.title}]]`),
    ].join('\n'),
  );
  await upsert(
    'skill',
    SKILL_TITLE,
    [
      '---',
      'name: fixture-reliable-calls',
      'description: Use when designing calls to another service, to keep them cheap and safe to repeat.',
      'allowed-tools: Read',
      '---',
      '## Instructions',
      '- Put unchanging text first in the prompt [[Cache stable prefixes#claim-1]].',
      '- Retry with jitter [[Retry with backoff#claim-1]].',
      '## Evals',
      '- Asked to design a client, it adds a timeout and an idempotency key.',
      '## Security review',
      '- Read only.',
      '## Versions',
      '- Any Claude model, December 2026',
      '## Notes',
      '- Cost and latency: a cached prefix is cheaper and faster to process.',
    ].join('\n'),
  );
}

/** The recording: an approved uploaded file with one audio row and an imported transcript. */
async function seedRecording(
  db: typeof import('../src/db.ts').db,
  schema: typeof import('../src/db.ts').schema,
  spaceId: string,
  userId: string,
): Promise<void> {
  const { activateRun, insertRun, linesToRun } = await import('@nrvo/transcripts');
  const { audioKey } = await import('../src/recordings.ts');
  const recId = newId('rec');
  const audioId = newId('aud');
  const objectKey = audioKey(spaceId, recId, audioId, 'wav');
  const wav = silentWav(RECORDING.audioSec);
  await db.insert(schema.recordings).values({
    id: recId,
    spaceId,
    title: RECORDING.title,
    kind: 'file',
    durationSec: RECORDING.durationSec,
    publishedOn: '2026-12-01',
    status: 'approved',
    proposedBy: userId,
    proposedVia: 'web',
    decidedBy: userId,
    decidedAt: new Date('2026-12-01T00:00:00Z'),
  });
  await db.insert(schema.audioSegments).values({
    id: audioId,
    sessionId: recId,
    ordinal: 1,
    startSec: 0,
    durationSec: RECORDING.audioSec,
    mimeType: 'audio/wav',
    origin: 'file',
    fileName: 'fixture-talk.wav',
    objectKey,
    sizeBytes: wav.length,
    status: 'transcribed',
    createdBy: userId,
  });
  if (storageAvailable()) {
    const { putObjectBody } = await import('@nrvo/kernel-pg/storage');
    await putObjectBody(objectKey, wav, 'audio/wav');
  }
  const run = linesToRun('fixture', transcriptLines(), 0);
  await db.transaction(async (tx) => {
    const row = await insertRun(tx, {
      sessionId: recId,
      audioSegmentId: audioId,
      kind: 'imported',
      run,
    });
    await activateRun(tx, row);
  });
}

/**
 * The CLI seeds only throw-away stacks: the database must be named by STUDY_DATABASE_URL and be a worktree
 * stack's (`wt_…`) or a fixture build's (`nrvo_fixture_…`), and an S3 bucket (when set) likewise
 * (`wt-…`, `nrvo-fixture-…`). Never the user's `autologger` / `study` databases or buckets.
 * Throws a FixtureTargetError; the CLI exits 3.
 */
export class FixtureTargetError extends Error {}
export function assertFixtureTarget(env: Record<string, string | undefined>): void {
  const url = env.STUDY_DATABASE_URL?.trim();
  if (!url)
    throw new FixtureTargetError(
      'STUDY_DATABASE_URL is not set: the fixture needs an explicit database.',
    );
  let name = '';
  try {
    name = decodeURIComponent(new URL(url).pathname.slice(1));
  } catch {
    throw new FixtureTargetError('STUDY_DATABASE_URL is not a valid database URL.');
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
    const { sqlClient } = await import('../src/db.ts');
    await sqlClient.end();
    console.log(`fixture seeded for ${OWNER_EMAIL}`);
  }
}
