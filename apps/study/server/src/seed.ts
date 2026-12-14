// `npm run seed -w @nrvo/study-server -- --email you@example.com`: create the first space,
// "Building distributed applications with Claude", in that person's personal team (signing them
// up if needed): the seed topic map and hub page, Anthropic's own domains on the allowlist as
// primary, and every other seed source proposed for a person to confirm in the web app.
// Idempotent: a second run finds the space by its code and only fills what is missing.

import { parseArgs } from 'node:util';
import { upsertUser } from '@nrvo/host-node';
import { type Actor, executeOp } from '@nrvo/kernel-pg';
import { createApp } from './app.ts';
import type { ProposedSource } from './contract.ts';
import { sqlClient } from './db.ts';
import { runMigrations } from './migrate.ts';

export const SEED_SPACE = {
  name: 'Building distributed applications with Claude',
  code: 'CLAUDEDEV',
  description:
    'Best practices, patterns, risks and decisions for building distributed applications with Claude — from trusted sources, with every claim cited — and the Claude Code skills and agents made from them.',
  topicMap: [
    'Architecture and orchestration of multi-agent systems',
    'The Claude API and model selection',
    'Prompt and context engineering',
    'Tools and MCP',
    'Agents and the Agent SDK',
    'Security: prompt injection, secrets, permissions, sandboxing',
    'Reliability: retries, idempotency, rate limits, fallbacks',
    'Evals and testing',
    'Observability and tracing',
    'Cost and latency',
    'Data, privacy and compliance',
    'Deployment and operations',
  ],
};

/**
 * Anthropic's own domains: allowlisted as primary at once, with every subdomain (`*.`: the docs
 * live on docs., code. and platform.), so an agent's proposal there is approved at once.
 */
export const SEED_PRIMARY = [
  {
    kind: 'domain',
    value: '*.anthropic.com',
    trust: 'primary',
    label: 'Anthropic (docs, engineering blog, research, news)',
  },
  {
    kind: 'domain',
    value: '*.claude.com',
    trust: 'primary',
    label: 'Claude docs and Claude Code docs',
  },
] as const;

/** Everything else from the design's seed list: proposed, for a person to confirm. */
export const SEED_PROPOSED: ProposedSource[] = [
  {
    kind: 'domain',
    value: 'modelcontextprotocol.io',
    trust: 'primary',
    label: 'MCP specification and docs',
    notes: 'The protocol’s own specification site.',
  },
  {
    kind: 'arxiv_query',
    value: 'cat:cs.CL AND (abs:"large language model" AND abs:agent)',
    trust: 'community',
    label: 'arXiv cs.CL: LLM agents',
    notes: 'Preprints: not peer-reviewed.',
  },
  {
    kind: 'arxiv_query',
    value: 'cat:cs.AI AND abs:"tool use"',
    trust: 'community',
    label: 'arXiv cs.AI: tool use',
    notes: 'Preprints: not peer-reviewed.',
  },
  {
    kind: 'arxiv_query',
    value: 'cat:cs.CR AND abs:"prompt injection"',
    trust: 'community',
    label: 'arXiv cs.CR: prompt injection',
    notes: 'Preprints: not peer-reviewed.',
  },
  {
    kind: 'domain',
    value: 'owasp.org',
    trust: 'reputable',
    label: 'OWASP (LLM Top 10, ASVS)',
    notes: 'Standards body for application security.',
  },
  {
    kind: 'domain',
    value: 'nist.gov',
    trust: 'reputable',
    label: 'NIST (AI RMF)',
    notes: 'US standards body; AI Risk Management Framework.',
  },
  {
    kind: 'domain',
    value: 'openai.com',
    trust: 'reputable',
    label: 'OpenAI research and engineering',
    notes: 'Peer lab.',
  },
  {
    kind: 'domain',
    value: 'deepmind.google',
    trust: 'reputable',
    label: 'Google DeepMind research',
    notes: 'Peer lab.',
  },
  {
    kind: 'domain',
    value: 'research.google',
    trust: 'reputable',
    label: 'Google Research',
    notes: 'Peer lab.',
  },
  {
    kind: 'domain',
    value: 'ai.meta.com',
    trust: 'reputable',
    label: 'Meta AI research',
    notes: 'Peer lab.',
  },
].map((p) => ({ ...p, proposedBy: 'seed' }) as ProposedSource);

const HUB_BODY = (topics: string[]) =>
  [
    'Research wiki for building distributed applications with Claude: every practice, pattern and risk carries claims cited to trusted sources, and the skills and agents in this space are built from those claims.',
    '',
    '## Topics',
    '',
    ...topics.map((t) => `- [[${t}]]`),
    '',
  ].join('\n');

export async function seed(email: string, name = ''): Promise<{ spaceId: string; userId: string }> {
  await runMigrations();
  createApp(); // configures the host (personal team on sign-up) and the MCP endpoint
  await import('./ops/index.ts');
  const user = await upsertUser({ email, name });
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
  const run = <T>(op: string, input: unknown) =>
    executeOp(op as never, input, actor, 'web') as Promise<T>;

  const existing = (await run<{ id: string; code: string }[]>('spaces.list', {})).find(
    (s) => s.code === SEED_SPACE.code,
  );
  const space =
    existing ??
    (await run<{ id: string }>('spaces.create', {
      name: SEED_SPACE.name,
      code: SEED_SPACE.code,
      kind: 'topic',
      description: SEED_SPACE.description,
      topicMap: SEED_SPACE.topicMap,
    }));

  type Src = {
    id: string;
    kind: string;
    value: string;
    trust: string;
    label: string | null;
    notes: string | null;
    pollIntervalMin: number;
  };
  const { sources } = await run<{ sources: Src[] }>('sources.list', { spaceId: space.id });
  const missing = SEED_PRIMARY.filter(
    (p) => !sources.some((s) => s.kind === p.kind && s.value === p.value),
  );
  if (missing.length)
    await run('sources.save', {
      spaceId: space.id,
      sources: [
        ...sources.map((s) => ({
          id: s.id,
          kind: s.kind,
          value: s.value,
          trust: s.trust,
          label: s.label ?? undefined,
          notes: s.notes ?? undefined,
          pollIntervalMin: s.pollIntervalMin,
        })),
        ...missing.map((m) => ({ ...m })),
      ],
    });
  if (!existing) await run('spaces.update', { spaceId: space.id, proposedSources: SEED_PROPOSED });

  const pages = await run<{ pages: { kind: string }[] }>('wiki.list', { showId: space.id });
  if (!pages.pages.some((p) => p.kind === 'hub'))
    await run('wiki.upsert', {
      showId: space.id,
      title: SEED_SPACE.name,
      kind: 'hub',
      bodyMd: HUB_BODY(SEED_SPACE.topicMap),
    });
  return { spaceId: space.id, userId: user.id };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({
    options: { email: { type: 'string' }, name: { type: 'string' } },
  });
  if (!values.email) {
    console.error('Usage: npm run seed -w @nrvo/study-server -- --email you@example.com');
    process.exit(1);
  }
  const r = await seed(values.email, values.name ?? '');
  console.log(`seeded space ${r.spaceId} for ${values.email}`);
  await sqlClient.end();
}
