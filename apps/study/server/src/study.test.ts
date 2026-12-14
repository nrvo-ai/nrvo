// Study's ops against real Postgres (its own migration set, never AutoLogger's database): tenancy
// and space scopes, then the research flow end to end — allowlist → propose (auto-approved on a
// primary domain) → fetch from a local fixture server → read → cite in a page → claims lint →
// skill gates → approval → export to a local bare repository.

import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureDocuments } from '@nrvo/documents';
import { appJwt, createAuthSession, mcpTools, upsertUser } from '@nrvo/host-node';
import { type Actor, claimJob, executeOp, type Surface } from '@nrvo/kernel-pg';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type FixtureServer,
  fakeResolver,
  fixtureOnly,
  startFixtureServer,
} from '../../../../packages/documents/test/server.ts';
import { createApp } from './app.ts';
import { db, sqlClient } from './db.ts';
import { tokenEnv } from './github.ts';
import { studyDocumentsHost } from './hosts.ts';
import { runMigrations } from './migrate.ts';
import { codeFrom } from './ops/study.ts';
import { runJob } from './worker.ts';

const ARTICLE = readFileSync(
  new URL('../../../../packages/documents/test/fixtures/article.html', import.meta.url),
  'utf8',
);

let fixtures: FixtureServer;

async function signUp(email: string, via: Actor['via'] = 'web'): Promise<Actor> {
  const u = await upsertUser({ email, name: email.split('@')[0]! });
  return {
    user: {
      id: u.id,
      email: u.email,
      name: u.name,
      isSuperadmin: u.isSuperadmin,
      status: u.status,
    },
    via,
    clientName: via === 'mcp' ? 'Test Agent' : null,
    tokenId: null,
    device: null,
  };
}

// biome-ignore lint/suspicious/noExplicitAny: test helper over every op's output
const call = (actor: Actor, op: string, input: unknown, surface: Surface = 'web'): Promise<any> =>
  executeOp(op as never, input, actor, surface);

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? String(e),
  );

async function drainJobs(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const job = await claimJob();
    if (!job) return;
    await runJob(job);
  }
}

/** Create Study's test database beside AutoLogger's when it is missing (CI has only one). */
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

beforeAll(async () => {
  await ensureDatabase();
  await runMigrations();
  await db.execute(
    sql`truncate kernel.users, kernel.teams, kernel.jobs, kernel.changes, study.spaces, documents.doc_sources, documents.documents, documents.doc_snapshots, documents.feed_items, knowledge.wiki_pages restart identity cascade`,
  );
  createApp();
  await import('./ops/index.ts');
  fixtures = await startFixtureServer();
  configureDocuments(studyDocumentsHost, () => ({
    resolver: fakeResolver(),
    allowAddress: fixtureOnly,
  }));
});

afterAll(async () => {
  await fixtures?.close();
  await sqlClient.end();
});

describe('tenancy', () => {
  it('gives every new account a personal team and keeps spaces to their team', async () => {
    const ana = await signUp('ana@example.test');
    const bo = await signUp('bo@example.test');
    const me = await call(ana, 'me.get', {});
    expect(me.personalTeamId).toBeTruthy();
    const teams = await call(ana, 'teams.list', {});
    expect(teams).toEqual([
      expect.objectContaining({ id: me.personalTeamId, role: 'owner', personal: true }),
    ]);
    const space = await call(ana, 'spaces.create', { name: 'Distributed systems reading' });
    expect(space).toMatchObject({ teamId: me.personalTeamId, code: 'DSR', access: 'manage' });
    expect(await call(bo, 'spaces.list', {})).toEqual([]);
    expect(await codeOf(call(bo, 'spaces.get', { spaceId: space.id }))).toBe('not_found');
    expect(await codeOf(call(bo, 'documents.list', { spaceId: space.id }))).toBe('not_found');
    expect(await codeOf(call(bo, 'wiki.list', { showId: space.id }))).toBe('not_found');
    // Agents suggest allowlist entries; only a person saves them.
    const agent = { ...ana, via: 'mcp' as const, clientName: 'Test Agent' };
    const after = await call(
      agent,
      'spaces.proposeSource',
      {
        spaceId: space.id,
        kind: 'domain',
        value: 'owasp.org',
        trust: 'reputable',
        notes: 'Standards body.',
      },
      'mcp',
    );
    expect(after.proposedSources).toEqual([
      expect.objectContaining({ value: 'owasp.org', proposedBy: 'Test Agent' }),
    ]);
    expect(
      await codeOf(call(agent, 'sources.save', { spaceId: space.id, sources: [] }, 'mcp')),
    ).toBe('not_found');
    // Resolving a proposal is a person's call, one atomic step.
    const pick = { spaceId: space.id, kind: 'domain', value: 'owasp.org' } as const;
    expect(
      await codeOf(call(agent, 'spaces.resolveProposal', { ...pick, accept: true }, 'mcp')),
    ).toBe('not_found');
    expect(await codeOf(call(bo, 'spaces.resolveProposal', { ...pick, accept: true }))).toBe(
      'not_found',
    );
    const resolved = await call(ana, 'spaces.resolveProposal', { ...pick, accept: true });
    expect(resolved.proposedSources).toEqual([]);
    const { sources } = await call(ana, 'sources.list', { spaceId: space.id });
    expect(sources.map((s: { value: string }) => s.value)).toEqual(['owasp.org']);
    expect(await codeOf(call(ana, 'spaces.resolveProposal', { ...pick, accept: false }))).toBe(
      'not_found',
    );
    expect(codeFrom('Building distributed applications with Claude')).toBe('BDAWC');
  });
});

describe('research flow', () => {
  it('goes from an allowlisted source to an exported, cited skill', async () => {
    const owner = await signUp('owner@example.test');
    const agent = { ...owner, via: 'mcp' as const, clientName: 'Research Agent' };
    const space = await call(owner, 'spaces.create', {
      name: 'Agents research',
      code: 'AGENTS',
      exportPluginName: undefined,
    });
    await call(owner, 'sources.save', {
      spaceId: space.id,
      sources: [{ kind: 'domain', value: 'docs.test', trust: 'primary' }],
    });
    fixtures.routes.set('docs.test/agents', () => ({
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: ARTICLE,
    }));

    // An agent proposes a page on a primary domain: approved at once and fetched.
    const proposed = await call(
      agent,
      'documents.propose',
      { spaceId: space.id, url: fixtures.url('docs.test', '/agents') },
      'mcp',
    );
    expect(proposed.document.status).toBe('approved');
    await drainJobs();
    const jobs = await call(agent, 'jobs.list', { spaceId: space.id }, 'mcp');
    expect(jobs.map((j: { status: string }) => j.status)).not.toContain('failed');
    const doc = await call(agent, 'documents.read', { documentId: proposed.document.id }, 'mcp');
    expect(doc.outline.length).toBeGreaterThan(2);
    expect(JSON.stringify(doc.sections)).toContain('simple, composable patterns');

    // Cite it in a practice page with a claim; lint finds the quote.
    const today = new Date().toISOString().slice(0, 10);
    const docId = proposed.document.id;
    await call(
      agent,
      'wiki.upsert',
      {
        showId: space.id,
        kind: 'practice',
        title: 'Start simple',
        bodyMd: [
          '## Summary',
          'Prefer simple, composable patterns before agent frameworks.',
          '## Claims',
          `- Prefer simple composable patterns over complex frameworks — status: consensus; applies: any; checked: ${today}; [lab](@doc:${docId}#"simple, composable patterns rather than complex frameworks")`,
        ].join('\n'),
      },
      'mcp',
    );
    const lint = await call(agent, 'wiki.lint', { showId: space.id }, 'mcp');
    expect(lint.study.docCitations.filter((c: { status: string }) => c.status !== 'same')).toEqual(
      [],
    );

    // A skill traced to that claim, its gates recorded by the agent, approved by the owner.
    const skillPage = await call(
      agent,
      'wiki.upsert',
      {
        showId: space.id,
        kind: 'skill',
        title: 'Start simple skill',
        bodyMd: [
          '---',
          'name: start-simple',
          'description: Use when designing an LLM application, before reaching for an agent framework.',
          'allowed-tools: Read',
          '---',
          '## Instructions',
          '- Start with the simplest composable pattern that works [[Start simple#claim-1]].',
          '## Evals',
          '- Asked to design a FAQ bot, it proposes a single prompt, not an agent.',
          '## Security review',
          '- Read only.',
          '## Versions',
          '- Any Claude model, December 2026',
          '## Notes',
          '- None.',
        ].join('\n'),
      },
      'mcp',
    );
    for (const gate of ['evals', 'trigger', 'security', 'validation'] as const)
      await call(
        agent,
        'wiki.recordGate',
        { pageId: skillPage.id, gate, result: 'pass', runId: `run-${gate}` },
        'mcp',
      );
    // Agents cannot approve or export.
    expect(
      await codeOf(
        call(agent, 'wiki.approve', { pageId: skillPage.id, revision: skillPage.revision }, 'mcp'),
      ),
    ).toBe('not_found');
    await call(owner, 'wiki.approve', { pageId: skillPage.id, revision: skillPage.revision });
    const dry = await call(owner, 'knowledge.export', {
      showId: space.id,
      version: '0.1.0',
      dryRun: true,
    });
    expect(dry.ok).toBe(true);
    await call(owner, 'spaces.update', {
      spaceId: space.id,
      exportPluginName: 'agent-patterns',
      exportLicense: 'Apache-2.0',
      exportAuthor: 'Study Owner',
    });
    const res = await call(owner, 'knowledge.export', { showId: space.id, version: '0.1.0' });
    expect(res.jobId).toBeTruthy();
    await drainJobs();
    const bare = join(process.env.STUDY_EXPORT_DIR!, `${space.id}.git`);
    const refs = execFileSync('git', ['ls-remote', bare], { encoding: 'utf8' });
    expect(refs).toContain('refs/tags/v0.1.0');
    // The export job reports what it pushed (the web app's export history).
    const exports = await call(owner, 'jobs.list', {
      spaceId: space.id,
      kinds: ['knowledge_export'],
    });
    const commit = refs.match(/^([0-9a-f]{40})\trefs\/heads\/release\/0\.1\.0$/m)?.[1];
    expect(exports).toEqual([
      expect.objectContaining({
        status: 'done',
        release: { version: '0.1.0', branch: 'release/0.1.0', tag: 'v0.1.0', commit },
      }),
    ]);
    expect(commit).toBeTruthy();
    const others = await call(owner, 'jobs.list', { spaceId: space.id, kinds: ['doc_fetch'] });
    expect(others[0].release).toBeNull();
    const skillMd = execFileSync(
      'git',
      ['--git-dir', bare, 'show', 'v0.1.0:skills/start-simple/SKILL.md'],
      {
        encoding: 'utf8',
      },
    );
    const manifest = execFileSync(
      'git',
      ['--git-dir', bare, 'show', 'v0.1.0:.claude-plugin/plugin.json'],
      { encoding: 'utf8' },
    );
    expect(JSON.parse(manifest)).toMatchObject({
      name: 'agent-patterns',
      license: 'Apache-2.0',
      author: { name: 'Study Owner' },
    });
    const license = execFileSync('git', ['--git-dir', bare, 'show', 'v0.1.0:LICENSE'], {
      encoding: 'utf8',
    });
    expect(license).toContain(`Copyright ${new Date().getUTCFullYear()} Study Owner`);
    expect(license).toContain('Apache License');
    expect(skillMd).toContain('Start with the simplest composable pattern');
    expect(skillMd).not.toContain('@doc:');
    const changes = await call(owner, 'changes.list', { spaceId: space.id });
    expect(changes.length).toBeGreaterThan(3);
  });
});

describe('evidence integrity', () => {
  it("auto-approves an agent's proposal only on an entry that names it", async () => {
    const owner = await signUp('scope@example.test');
    const agent = { ...owner, via: 'mcp' as const, clientName: 'Agent' };
    const space = await call(owner, 'spaces.create', { name: 'Scopes', code: 'SCP' });
    await call(owner, 'sources.save', {
      spaceId: space.id,
      sources: [
        { kind: 'domain', value: 'plain.test', trust: 'primary' },
        { kind: 'domain', value: '*.wild.test', trust: 'reputable' },
        // A path entry matches its own port only (the fixture server's).
        {
          kind: 'domain',
          value: `hub.test:${new URL(fixtures.url('hub.test', '/')).port}/anthropics`,
          trust: 'primary',
        },
        { kind: 'domain', value: 'low.test', trust: 'community' },
      ],
    });
    const status = async (actor: Actor, host: string, path: string) =>
      (
        await call(
          actor,
          'documents.propose',
          { spaceId: space.id, url: fixtures.url(host, path) },
          actor.via === 'mcp' ? 'mcp' : 'web',
        )
      ).document.status;
    expect(await status(agent, 'plain.test', '/a')).toBe('approved');
    expect(await status(agent, 'docs.plain.test', '/a')).toBe('proposed');
    expect(await status(agent, 'docs.wild.test', '/a')).toBe('approved');
    expect(await status(agent, 'hub.test', '/anthropics/sdk')).toBe('approved');
    expect(await status(agent, 'hub.test', '/someone/sdk')).toBe('proposed');
    expect(await status(agent, 'low.test', '/a')).toBe('proposed');
    // A person adding a URL keeps the module's rule: any match at primary/reputable trust.
    expect(await status(owner, 'docs.plain.test', '/b')).toBe('approved');
  });

  it('withdrawing a cited document weakens its claim and blocks the skill; undo restores it', async () => {
    const owner = await signUp('withdraw@example.test');
    const agent = { ...owner, via: 'mcp' as const, clientName: 'Agent' };
    const space = await call(owner, 'spaces.create', { name: 'Withdraw', code: 'WDR' });
    await call(owner, 'sources.save', {
      spaceId: space.id,
      sources: [{ kind: 'domain', value: 'docs.test', trust: 'primary' }],
    });
    fixtures.routes.set('docs.test/agents', () => ({
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: ARTICLE,
    }));
    const { document } = await call(
      agent,
      'documents.propose',
      { spaceId: space.id, url: fixtures.url('docs.test', '/agents') },
      'mcp',
    );
    await drainJobs();
    const today = new Date().toISOString().slice(0, 10);
    const practice = await call(
      agent,
      'wiki.upsert',
      {
        showId: space.id,
        kind: 'practice',
        title: 'Start simple',
        bodyMd: [
          '## Summary',
          'Simple first.',
          '## Claims',
          `- Prefer simple composable patterns — status: consensus; applies: any; checked: ${today}; [lab](@doc:${document.id}#"simple, composable patterns rather than complex frameworks")`,
        ].join('\n'),
      },
      'mcp',
    );
    const skill = await call(
      agent,
      'wiki.upsert',
      {
        showId: space.id,
        kind: 'skill',
        title: 'Start simple skill',
        bodyMd: [
          '---',
          'name: start-simple',
          'description: Use when designing an LLM application.',
          'allowed-tools: Read',
          '---',
          '## Instructions',
          '- Start with the simplest composable pattern [[Start simple#claim-1]].',
          '## Evals',
          '- A FAQ bot gets a single prompt.',
          '## Security review',
          '- Read only.',
          '## Versions',
          '- Any Claude model',
          '## Notes',
          '- None.',
        ].join('\n'),
      },
      'mcp',
    );
    for (const gate of ['evals', 'trigger', 'security', 'validation'] as const)
      await call(
        agent,
        'wiki.recordGate',
        { pageId: skill.id, gate, result: 'pass', runId: 'r' },
        'mcp',
      );
    await call(owner, 'wiki.approve', { pageId: skill.id, revision: skill.revision });
    const lint = async () => (await call(agent, 'wiki.lint', { showId: space.id }, 'mcp')).study;
    const exportOk = async () =>
      (await call(owner, 'knowledge.export', { showId: space.id, version: '0.1.0', dryRun: true }))
        .ok;
    expect(await exportOk()).toBe(true);
    const cites = await call(
      agent,
      'wiki.list',
      { showId: space.id, citesDocument: document.id },
      'mcp',
    );
    expect(cites.pages).toEqual([
      expect.objectContaining({ id: practice.id, docCitationCount: 1, docClaims: ['claim-1'] }),
    ]);

    // Withdrawing is a person's decision in the web app, with a note.
    expect(
      await codeOf(
        call(agent, 'documents.withdraw', { documentId: document.id, note: 'x' }, 'mcp'),
      ),
    ).toBe('not_found');
    expect(mcpTools().tools.map((t) => t.name)).not.toContain('documents_withdraw');
    await call(owner, 'documents.withdraw', { documentId: document.id, note: 'Retracted post' });
    let study = await lint();
    expect(study.docCitations[0].items[0].status).toBe('withdrawn');
    expect(study.claims[0].issues[0]).toMatch(/^claim-1: needs a primary or reputable source/);
    const blocked = study.skills[0];
    expect(blocked.issues.map((i: { gate: string }) => i.gate)).toEqual([
      'traceability',
      'versions',
    ]);
    expect(blocked.approvable).toBe(false);
    expect(await exportOk()).toBe(false);
    const found = await call(
      agent,
      'documents.find',
      { spaceId: space.id, query: 'composable' },
      'mcp',
    );
    expect(found.hits).toEqual([]);

    // Undo from the change log approves it again: the skill ships again.
    const [withdrawal] = await call(owner, 'changes.list', { spaceId: space.id });
    expect(withdrawal.summary).toMatch(/^Withdrew /);
    await call(owner, 'changes.revert', { changeId: withdrawal.id });
    study = await lint();
    expect(study.skills[0].issues).toEqual([]);
    expect(await exportOk()).toBe(true);

    // Lowering the source's tier weakens the claim at once (read live, not copied at propose).
    const { sources } = await call(owner, 'sources.list', { spaceId: space.id });
    await call(owner, 'sources.save', {
      spaceId: space.id,
      add: [{ ...sources[0], trust: 'community', label: undefined, notes: undefined }],
    });
    study = await lint();
    expect(study.claims[0].issues[0]).toMatch(/^claim-1: needs a primary or reputable source/);
    expect(study.skills[0].approvable).toBe(false);
    const hits = await call(
      agent,
      'documents.find',
      { spaceId: space.id, query: 'composable' },
      'mcp',
    );
    expect(hits.hits[0].trust).toBe('community');
    await call(owner, 'sources.save', { spaceId: space.id, remove: [sources[0].id] });
    const listed = await call(owner, 'documents.list', { spaceId: space.id });
    expect(listed.documents[0].trust).toBeNull();
  });
});

describe('GitHub App push', () => {
  it('signs an RS256 app JWT and passes the token to git only through the environment', () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const jwt = appJwt('12345', privateKey, Date.UTC(2026, 11, 10));
    const [, body] = jwt.split('.');
    const claims = JSON.parse(Buffer.from(body!, 'base64url').toString());
    expect(claims).toMatchObject({ iss: '12345' });
    expect(claims.exp - claims.iat).toBe(540);
    const e = tokenEnv('ghs_secret');
    expect(e.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraHeader');
    expect(Buffer.from(e.GIT_CONFIG_VALUE_0!.split(' ').at(-1)!, 'base64').toString()).toBe(
      'x-access-token:ghs_secret',
    );
    expect(tmpdir()).toBeTruthy();
  });

  it('exports only to allowlisted owners, through their own installation', async () => {
    const { checkInstallation } = await import('./github.ts');
    const answer = (login: string) =>
      (async () => new Response(JSON.stringify({ account: { login } }))) as typeof fetch;
    const jwt = () => 'jwt';
    // Owner not on STUDY_EXPORT_OWNERS (the test config allows only "octo").
    expect(await codeOf(checkInstallation('1', 'evil/plugin', answer('evil'), jwt))).toBe(
      'bad_request',
    );
    // An installation belonging to someone else.
    expect(await codeOf(checkInstallation('1', 'octo/plugin', answer('mallory'), jwt))).toBe(
      'bad_request',
    );
    expect(await codeOf(checkInstallation('1', 'OCTO/plugin', answer('octo'), jwt))).toBe('ok');
    // Repository names are GitHub names: no traversal.
    const owner = await signUp('gh@example.test');
    const space = await call(owner, 'spaces.create', { name: 'Exports', code: 'EXP' });
    for (const exportRepo of ['octo/..', 'octo/a..b', '../octo/x', 'octo/x/y'])
      expect(
        await codeOf(call(owner, 'spaces.update', { spaceId: space.id, exportRepo })),
      ).not.toBe('ok');
  });
});

describe('export target', () => {
  it('saves a GitHub target only as repo + installation, checked against the App', async () => {
    const owner = await signUp('target@example.test');
    const space = await call(owner, 'spaces.create', { name: 'Target', code: 'TGT' });
    const save = (patch: object) =>
      codeOf(call(owner, 'spaces.update', { spaceId: space.id, ...patch }));
    const github = { exportRepo: 'octo/plugin', exportInstallationId: '42' };
    // Without the App (the test config has no GITHUB_APP_ID): refused, the local target saves.
    expect(await save(github)).toBe('unavailable');
    expect(await save({ exportRepo: null, exportInstallationId: null })).toBe('ok');
    // Both or neither.
    expect(await save({ exportRepo: 'octo/plugin' })).toBe('bad_request');
    expect(await save({ exportInstallationId: '42' })).toBe('bad_request');

    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const keyPath = join(tmpdir(), `study-test-app-${randomBytes(4).toString('hex')}.pem`);
    writeFileSync(keyPath, privateKey);
    const { env } = await import('./env.ts');
    const saved = { ...env.github };
    const lookups: string[] = [];
    // GitHub's installation lookup, stubbed (no network): installation 42 belongs to octo.
    vi.stubGlobal('fetch', async (url: string) => {
      lookups.push(url);
      return url.endsWith('/app/installations/42')
        ? new Response(JSON.stringify({ account: { login: 'octo' } }))
        : new Response('{}', { status: 404 });
    });
    try {
      Object.assign(env.github, { appId: '1', privateKeyPath: keyPath });
      expect(await save({ exportRepo: 'evil/plugin', exportInstallationId: '42' })).toBe(
        'bad_request',
      );
      expect(lookups).toEqual([]);
      expect(await save({ ...github, exportInstallationId: '7' })).toBe('bad_request');
      expect(await save(github)).toBe('ok');
      expect(lookups.at(-1)).toMatch(/\/app\/installations\/42$/);
      const after = await call(owner, 'spaces.get', { spaceId: space.id });
      expect(after).toMatchObject(github);
      // A name change does not look the installation up again.
      const n = lookups.length;
      expect(await save({ name: 'Target 2' })).toBe('ok');
      expect(lookups.length).toBe(n);
    } finally {
      vi.unstubAllGlobals();
      Object.assign(env.github, saved);
      rmSync(keyPath, { force: true });
    }
  });
});

describe('export license and author', () => {
  it('saves an SPDX license and an author, validated and undoable', async () => {
    const owner = await signUp('license@example.test');
    const space = await call(owner, 'spaces.create', { name: 'Licensed', code: 'LIC' });
    const save = (patch: object) =>
      codeOf(call(owner, 'spaces.update', { spaceId: space.id, ...patch }));
    // Input validation (zod) rejects these before the op runs.
    for (const bad of [
      { exportLicense: 'GPL-3.0' },
      { exportAuthor: '' },
      { exportAuthor: 'Line\nbreak' },
      { exportAuthor: 'x'.repeat(101) },
    ])
      expect(await save(bad)).not.toBe('ok');
    for (const exportLicense of ['MIT', 'Apache-2.0', 'BSD-3-Clause', 'ISC', 'CC-BY-4.0', null])
      expect(await save({ exportLicense })).toBe('ok');
    expect(await save({ exportLicense: 'MIT', exportAuthor: '  Ada Lovelace ' })).toBe('ok');
    expect(await call(owner, 'spaces.get', { spaceId: space.id })).toMatchObject({
      exportLicense: 'MIT',
      exportAuthor: 'Ada Lovelace',
    });
    expect(await save({ exportAuthor: null })).toBe('ok');
    const [last] = await call(owner, 'changes.list', { spaceId: space.id });
    await call(owner, 'changes.revert', { changeId: last.id });
    expect(await call(owner, 'spaces.get', { spaceId: space.id })).toMatchObject({
      exportLicense: 'MIT',
      exportAuthor: 'Ada Lovelace',
    });
  });
});

describe('MCP tool list', () => {
  it("describes the wiki tools in Study's words, not AutoLogger's", () => {
    const wiki = mcpTools().tools.filter((t) => t.name.startsWith('wiki_'));
    expect(wiki.length).toBeGreaterThanOrEqual(10);
    for (const t of wiki) {
      // Wire names (showId, sessionId, citesSession, unknown_session, goneSessions) are fine.
      const prose = (t.description ?? '').replace(
        /\b(showId|sessionId|citesSession|unknown_session|goneSessions)\b/g,
        '',
      );
      expect(prose, t.name).not.toMatch(
        /\bshows?\b|\bsessions?\b|shows_list|sessions_list|\/sessions\/|recaps?\b|episodes?\b|transcript_text/i,
      );
    }
    const upsert = wiki.find((t) => t.name === 'wiki_upsert')!.description!;
    for (const s of ['@doc:<documentId>#"exact quote"', '@<recordingId>:', '## Claims', '"skill"'])
      expect(upsert).toContain(s);
    // Ranked wiki search is Study's (AutoLogger's own `search` covers its wiki).
    expect(wiki.find((t) => t.name === 'wiki_search')!.description).toContain('space wiki');
    // wiki_lint keeps the research note after Study's text.
    expect(wiki.find((t) => t.name === 'wiki_lint')!.description).toContain(' study (this wiki');
  });
});

describe('spaceId alias', () => {
  it("lets agents name a space wiki by spaceId as well as the modules' showId", async () => {
    const ana = await signUp('alias@example.test');
    const agent = { ...ana, via: 'mcp' as const, clientName: 'Test Agent' };
    const space = await call(ana, 'spaces.create', { name: 'Alias reading' });
    const page = await call(
      agent,
      'wiki.upsert',
      { spaceId: space.id, kind: 'concept', title: 'Idempotency', bodyMd: 'Retry safely.' },
      'mcp',
    );
    expect(page.id).toBeTruthy();
    const listed = await call(agent, 'wiki.list', { spaceId: space.id }, 'mcp');
    expect(listed.pages.map((p: { title: string }) => p.title)).toContain('Idempotency');
    expect((await call(ana, 'wiki.list', { spaceId: space.id })).total).toBe(listed.total);
    expect(
      await codeOf(call(agent, 'wiki.list', { spaceId: space.id, showId: space.id }, 'mcp')),
    ).toBe('bad_request');
    // Ops with their own spaceId keep it; no alias is added there.
    await call(agent, 'documents.list', { spaceId: space.id }, 'mcp');

    const tools = mcpTools().tools;
    const props = (name: string) => {
      const schema = tools.find((t) => t.name === name)!.inputSchema;
      return { keys: Object.keys(schema.properties ?? {}), required: schema.required ?? [] };
    };
    const list = props('wiki_list');
    expect(list.keys.indexOf('spaceId')).toBe(list.keys.indexOf('showId') - 1);
    // A required showId (wiki_claims) is required no more: either name will do.
    const claims = props('wiki_claims');
    expect(claims.keys).toContain('spaceId');
    expect(claims.required).not.toContain('showId');
    expect(props('documents_list').keys.filter((k) => k === 'spaceId')).toHaveLength(1);
  });
});

describe('seed', () => {
  it('creates the first space once: hub, Anthropic domains allowlisted, the rest proposed', async () => {
    const { seed, SEED_PROPOSED } = await import('./seed.ts');
    const first = await seed('seed@example.test');
    const again = await seed('seed@example.test');
    expect(again.spaceId).toBe(first.spaceId);
    const actor = await signUp('seed@example.test');
    const space = await call(actor, 'spaces.get', { spaceId: first.spaceId });
    expect(space).toMatchObject({ code: 'CLAUDEDEV', access: 'manage' });
    expect(space.topicMap).toHaveLength(12);
    expect(space.proposedSources).toHaveLength(SEED_PROPOSED.length);
    const { sources } = await call(actor, 'sources.list', { spaceId: first.spaceId });
    expect(sources.map((s: { value: string; trust: string }) => [s.value, s.trust])).toEqual([
      ['*.anthropic.com', 'primary'],
      ['*.claude.com', 'primary'],
    ]);
    const { pages } = await call(actor, 'wiki.list', { showId: first.spaceId });
    expect(pages.map((p: { kind: string }) => p.kind)).toEqual(['hub']);
  });
});

describe('undo rules', () => {
  it('lets an agent undo only agents’ changes, and only an item’s latest change', async () => {
    const owner = await signUp('undo@example.test');
    const agent = { ...owner, via: 'mcp' as const, clientName: 'Agent' };
    const space = await call(owner, 'spaces.create', { name: 'Undo rules', code: 'UNDO' });
    await call(owner, 'sources.save', {
      spaceId: space.id,
      sources: [{ kind: 'domain', value: 'docs.test', trust: 'primary' }],
    });
    await call(owner, 'spaces.update', { spaceId: space.id, description: 'first' });
    await call(owner, 'spaces.update', { spaceId: space.id, description: 'second' });
    const log = await call(owner, 'changes.list', { spaceId: space.id });
    const byOp = (op: string) => log.filter((c: { op: string }) => c.op === op);
    // A person's allowlist and settings changes: an agent may not undo them.
    for (const c of [...byOp('sources.save'), ...byOp('spaces.update')])
      expect(await codeOf(call(agent, 'changes.revert', { changeId: c.id }, 'mcp'))).toBe(
        'forbidden',
      );
    // Only the latest change of an item can be undone.
    const [newer, older] = byOp('spaces.update');
    expect(await codeOf(call(owner, 'changes.revert', { changeId: older.id }))).toBe('conflict');
    await call(owner, 'changes.revert', { changeId: newer.id });
    expect((await call(owner, 'spaces.get', { spaceId: space.id })).description).toBe('first');
    // An agent's own proposal can be undone by the agent.
    await call(
      agent,
      'spaces.proposeSource',
      { spaceId: space.id, kind: 'domain', value: 'nist.gov', trust: 'reputable', notes: 'x' },
      'mcp',
    );
    const [mine] = (await call(agent, 'changes.list', { spaceId: space.id }, 'mcp')).filter(
      (c: { op: string }) => c.op === 'spaces.proposeSource',
    );
    expect(await codeOf(call(agent, 'changes.revert', { changeId: mine.id }, 'mcp'))).toBe('ok');
  });
});

describe('revert safety', () => {
  const opChanges = async (actor: Actor, spaceId: string, op: string) =>
    (await call(actor, 'changes.list', { spaceId })).filter((c: { op: string }) => c.op === op);

  it('never lets an agent re-approve a document a person rejected', async () => {
    const owner = await signUp('reject@example.test');
    const agent = { ...owner, via: 'mcp' as const, clientName: 'Agent' };
    const space = await call(owner, 'spaces.create', { name: 'Rejections', code: 'REJ' });
    const { document } = await call(
      agent,
      'documents.propose',
      { spaceId: space.id, url: 'https://elsewhere.test/post' },
      'mcp',
    );
    expect(document.status).toBe('proposed');
    await call(owner, 'documents.reject', { documentId: document.id, note: 'Not trusted.' });
    const [rejection] = await opChanges(owner, space.id, 'documents.reject');
    const [proposal] = await opChanges(owner, space.id, 'documents.propose');
    // Undoing the rejection is a person's call; undoing the proposal would skip the rejection.
    expect(await codeOf(call(agent, 'changes.revert', { changeId: rejection.id }, 'mcp'))).toBe(
      'forbidden',
    );
    expect(await codeOf(call(agent, 'changes.revert', { changeId: proposal.id }, 'mcp'))).toBe(
      'conflict',
    );
    expect(await codeOf(call(agent, 'documents.approve', { documentId: document.id }, 'mcp'))).toBe(
      'not_found',
    );
    const again = await call(
      agent,
      'documents.propose',
      { spaceId: space.id, url: 'https://elsewhere.test/post' },
      'mcp',
    );
    expect(again).toMatchObject({ created: false, document: { status: 'rejected' } });
    // Undo writes back only the decision, and refuses when it moved on outside the change log.
    await db.execute(
      sql`update documents.documents set status = 'approved', latest_snapshot_id = 'snp_x' where id = ${document.id}`,
    );
    expect(await codeOf(call(owner, 'changes.revert', { changeId: rejection.id }))).toBe(
      'conflict',
    );
    await db.execute(
      sql`update documents.documents set status = 'rejected' where id = ${document.id}`,
    );
    await call(owner, 'changes.revert', { changeId: rejection.id });
    const [row] = await db.execute<{ status: string; latest_snapshot_id: string }>(
      sql`select status, latest_snapshot_id from documents.documents where id = ${document.id}`,
    );
    expect(row).toMatchObject({ status: 'proposed', latest_snapshot_id: 'snp_x' });
  });

  it('never lets an agent restore a removed or downgraded allowlist source', async () => {
    const owner = await signUp('allow@example.test');
    const agent = { ...owner, via: 'mcp' as const, clientName: 'Agent' };
    const space = await call(owner, 'spaces.create', { name: 'Allowlist', code: 'ALW' });
    const { sources } = await call(owner, 'sources.save', {
      spaceId: space.id,
      sources: [
        { kind: 'domain', value: 'keep.test', trust: 'primary' },
        { kind: 'domain', value: 'gone.test', trust: 'primary' },
      ],
    });
    const keep = sources.find((s: { value: string }) => s.value === 'keep.test');
    await call(owner, 'sources.save', {
      spaceId: space.id,
      sources: [{ id: keep.id, kind: 'domain', value: 'keep.test', trust: 'community' }],
    });
    const changed = (await opChanges(owner, space.id, 'sources.save')).filter(
      (c: { kind: string }) => c.kind !== 'create',
    );
    expect(changed.map((c: { kind: string }) => c.kind).sort()).toEqual(['delete', 'update']);
    for (const c of changed)
      expect(await codeOf(call(agent, 'changes.revert', { changeId: c.id }, 'mcp'))).toBe(
        'forbidden',
      );
    // A person's undo of the downgrade restores the trust tier, not the worker's poll state.
    await db.execute(
      sql`update documents.doc_sources set poll_error = 'later' where id = ${keep.id}`,
    );
    const downgrade = changed.find((c: { kind: string }) => c.kind === 'update');
    await call(owner, 'changes.revert', { changeId: downgrade.id });
    const after = await call(owner, 'sources.list', { spaceId: space.id });
    expect(after.sources).toEqual([
      expect.objectContaining({ value: 'keep.test', trust: 'primary', pollError: 'later' }),
    ]);
  });

  it('undoes a proposal without touching the space’s settings, and an accepted one source and all', async () => {
    const owner = await signUp('proposals@example.test');
    const agent = { ...owner, via: 'mcp' as const, clientName: 'Agent' };
    const space = await call(owner, 'spaces.create', { name: 'Proposals', code: 'PRP' });
    const propose = (value: string) =>
      call(
        agent,
        'spaces.proposeSource',
        { spaceId: space.id, kind: 'domain', value, trust: 'reputable', notes: 'x' },
        'mcp',
      );
    await propose('one.test');
    await call(owner, 'spaces.update', { spaceId: space.id, name: 'Renamed' });
    const [mine] = await opChanges(owner, space.id, 'spaces.proposeSource');
    await call(agent, 'changes.revert', { changeId: mine.id }, 'mcp');
    const now = await call(owner, 'spaces.get', { spaceId: space.id });
    expect(now).toMatchObject({ name: 'Renamed', proposedSources: [] });

    // Accepted: the agent can no longer take its proposal back; a person's undo of the
    // allowlist row removes the source.
    await propose('two.test');
    await call(owner, 'spaces.resolveProposal', {
      spaceId: space.id,
      kind: 'domain',
      value: 'two.test',
      accept: true,
    });
    const [second] = await opChanges(owner, space.id, 'spaces.proposeSource');
    expect(await codeOf(call(agent, 'changes.revert', { changeId: second.id }, 'mcp'))).toBe(
      'conflict',
    );
    const resolved = await opChanges(owner, space.id, 'spaces.resolveProposal');
    expect(resolved.map((c: { entity: string }) => c.entity).sort()).toEqual([
      'doc_source',
      'space_proposals',
    ]);
    const added = resolved.find((c: { entity: string }) => c.entity === 'doc_source');
    expect(await codeOf(call(agent, 'changes.revert', { changeId: added.id }, 'mcp'))).toBe(
      'forbidden',
    );
    await call(owner, 'changes.revert', { changeId: added.id });
    expect((await call(owner, 'sources.list', { spaceId: space.id })).sources).toEqual([]);
  });
});

describe('OAuth connectors', () => {
  it('connects an agent through the consent page, with Study’s own session cookie', async () => {
    const app = createApp();
    const base = 'http://localhost:5183';
    const user = await signUp('oauth@example.test');
    const space = await call(user, 'spaces.create', { name: 'OAuth', code: 'OAU' });
    const json = { 'content-type': 'application/json' };
    // OAuth discovery names this app, not another one on the platform.
    const resource = await app.request('/.well-known/oauth-protected-resource');
    expect(((await resource.json()) as { resource_name: string }).resource_name).toBe('Study');
    const reg = await app.request('/oauth/register', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/cb'] }),
    });
    const client = (await reg.json()) as { client_id: string };
    expect(reg.status).toBe(201);
    const verifier = randomBytes(32).toString('base64url');
    const authorize = new URL(`${base}/oauth/authorize`);
    for (const [k, v] of Object.entries({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: 'https://claude.ai/cb',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state: 'st',
      scope: 'study',
      resource: `${base}/mcp`,
    }))
      authorize.searchParams.set(k, v);
    const auth = await app.request(authorize.pathname + authorize.search);
    const consent = new URL(auth.headers.get('location')!);
    expect(`${consent.origin}${consent.pathname}`).toBe(`${base}/oauth/consent`);
    const requestId = consent.searchParams.get('request')!;

    // What the consent page reads and posts. AutoLogger's cookie name is not Study's.
    const token = await createAuthSession(user.user.id);
    const wrongCookie = { cookie: `al_session=${token}` };
    const cookie = { cookie: `study_session=${token}` };
    expect(
      (await app.request(`/api/oauth/requests/${requestId}`, { headers: wrongCookie })).status,
    ).toBe(401);
    const info = await app.request(`/api/oauth/requests/${requestId}`, { headers: cookie });
    expect(await info.json()).toMatchObject({
      ok: true,
      data: { clientName: 'Claude', redirectHost: 'claude.ai', scope: 'study' },
    });
    const decision = await app.request(`/api/oauth/requests/${requestId}/decision`, {
      method: 'POST',
      headers: { ...cookie, ...json },
      body: JSON.stringify({ approve: true }),
    });
    const back = new URL(
      ((await decision.json()) as { data: { redirectTo: string } }).data.redirectTo,
    );
    expect(back.searchParams.get('state')).toBe('st');

    const tok = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: back.searchParams.get('code')!,
        code_verifier: verifier,
        redirect_uri: 'https://claude.ai/cb',
        client_id: client.client_id,
        resource: `${base}/mcp`,
      }),
    });
    const { access_token, refresh_token } = (await tok.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(tok.status).toBe(200);

    const mcp = await app.request('/mcp', {
      method: 'POST',
      headers: {
        ...json,
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'spaces_get', arguments: { spaceId: space.id } },
      }),
    });
    expect(await mcp.text()).toContain(space.id);

    // Refresh rotates the pair; reusing the old refresh token revokes the whole grant.
    const refresh = (token: string) =>
      app.request('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: token,
          client_id: client.client_id,
        }),
      });
    const rotated = await refresh(refresh_token);
    expect(rotated.status).toBe(200);
    const next = (await rotated.json()) as { access_token: string; refresh_token: string };
    expect(next.refresh_token).not.toBe(refresh_token);
    const reused = await refresh(refresh_token);
    expect(reused.status).toBe(400);
    expect(((await reused.json()) as { error: string }).error).toBe('invalid_grant');
    expect((await refresh(next.refresh_token)).status).toBe(400);
  });
});

describe('ops for the web app', () => {
  it('locates a cited quote in the latest snapshot, with documents.read’s access', async () => {
    const owner = await signUp('locate@example.test');
    const stranger = await signUp('stranger@example.test');
    const agent = { ...owner, via: 'mcp' as const, clientName: 'Agent' };
    const space = await call(owner, 'spaces.create', { name: 'Locate', code: 'LOC' });
    await call(owner, 'sources.save', {
      spaceId: space.id,
      add: [{ kind: 'domain', value: 'docs.test', trust: 'primary' }],
    });
    fixtures.routes.set('docs.test/locate', () => ({
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: ARTICLE,
    }));
    const { document } = await call(owner, 'documents.propose', {
      spaceId: space.id,
      url: fixtures.url('docs.test', '/locate'),
    });
    const exact = 'simple, composable patterns rather than complex frameworks';
    const locate = (input: Record<string, unknown>, actor = owner, surface: Surface = 'web') =>
      call(actor, 'documents.locate', { documentId: document.id, ...input }, surface);
    expect(await locate({ exact })).toMatchObject({ status: 'gone', snapshotId: null });
    await drainJobs();

    const found = await locate({ exact }, agent, 'mcp');
    expect(found).toMatchObject({ status: 'same', snapshotId: expect.any(String) });
    expect(found.end - found.start).toBe(exact.length);
    expect(await locate({ exact, sectionPath: found.sectionPath })).toMatchObject({
      status: 'same',
    });
    expect(await locate({ exact, sectionPath: 'no-such-section' })).toMatchObject({
      status: 'moved',
      sectionPath: found.sectionPath,
    });
    expect(
      await locate({ exact: 'simple, composable patterns rather than complicated frameworks' }),
    ).toMatchObject({ status: 'changed', sectionPath: found.sectionPath });
    expect(await locate({ exact: 'a sentence this article never contains anywhere' })).toEqual({
      status: 'gone',
      snapshotId: found.snapshotId,
      sectionPath: null,
      start: null,
      end: null,
    });
    expect(await codeOf(locate({ exact }, stranger))).toBe('not_found');
  });

  it('fetches a document again on request, once nothing is queued for it', async () => {
    const owner = await signUp('refetch@example.test');
    const agent = { ...owner, via: 'mcp' as const, clientName: 'Agent' };
    const space = await call(owner, 'spaces.create', { name: 'Refetch', code: 'RFT' });
    await call(owner, 'sources.save', {
      spaceId: space.id,
      add: [{ kind: 'domain', value: 'docs.test', trust: 'primary' }],
    });
    fixtures.routes.set('docs.test/flaky', () => ({ body: ARTICLE }));
    const { document } = await call(agent, 'documents.propose', {
      spaceId: space.id,
      url: fixtures.url('docs.test', '/flaky'),
    });
    const refetch = () => call(agent, 'documents.refetch', { documentId: document.id }, 'mcp');
    expect(await codeOf(refetch())).toBe('conflict');
    await db.execute(
      sql`update kernel.jobs set status = 'failed', attempts = 99 where payload->>'documentId' = ${document.id}`,
    );
    expect(await codeOf(refetch())).toBe('ok');
    expect(await codeOf(refetch())).toBe('conflict');
    await drainJobs();
    const { documents: docs } = await call(agent, 'documents.list', { spaceId: space.id }, 'mcp');
    expect(docs[0]).toMatchObject({ fetchError: null, latestSnapshotId: expect.any(String) });
  });

  it('lets agents triage proposed documents with a note and a topic hint, undoably', async () => {
    const owner = await signUp('triage@example.test');
    const reader = await signUp('triage-reader@example.test');
    const agent = { ...owner, via: 'mcp' as const, clientName: 'Agent' };
    const space = await call(owner, 'spaces.create', { name: 'Triage', code: 'TRI' });
    const { document } = await call(
      agent,
      'documents.propose',
      { spaceId: space.id, url: 'https://elsewhere.test/paper', note: 'from the arXiv feed' },
      'mcp',
    );
    const note = (input: Record<string, unknown>, actor: Actor = agent) =>
      call(actor, 'documents.note', { documentId: document.id, ...input }, 'mcp');
    expect(
      await note({
        note: 'off-topic: protein folding, not agents',
        topic: 'off-topic',
        verdict: 'off-topic',
      }),
    ).toMatchObject({
      note: 'from the arXiv feed',
      triageNote: 'off-topic: protein folding, not agents',
      triageTopic: 'off-topic',
      triageVerdict: 'off-topic',
      triagedBy: owner.user.id,
    });
    // topic and verdict omitted: kept.
    expect(await note({ note: 'still off-topic' })).toMatchObject({
      triageNote: 'still off-topic',
      triageTopic: 'off-topic',
      triageVerdict: 'off-topic',
    });
    const byVerdict = async (verdict: string) =>
      (await call(owner, 'documents.list', { spaceId: space.id, verdict } as never)).total;
    expect([
      await byVerdict('off-topic'),
      await byVerdict('relevant'),
      await byVerdict('none'),
    ]).toEqual([1, 0, 0]);
    expect(await note({ note: 'on second look, relevant', verdict: 'relevant' })).toMatchObject({
      triageVerdict: 'relevant',
    });
    expect(await codeOf(note({ note: 'x' }, reader))).toBe('not_found');
    // Undo restores the previous triage only.
    const [latest] = (await call(owner, 'changes.list', { spaceId: space.id })).filter(
      (c: { op: string }) => c.op === 'documents.note',
    );
    await call(agent, 'changes.revert', { changeId: latest.id }, 'mcp');
    const { documents: docs } = await call(owner, 'documents.list', {
      spaceId: space.id,
      status: 'proposed',
    });
    expect(docs[0]).toMatchObject({
      status: 'proposed',
      triageNote: 'still off-topic',
      triageVerdict: 'off-topic',
    });
    expect(await note({ note: 'unsure', verdict: null })).toMatchObject({ triageVerdict: null });
    expect(await byVerdict('none')).toBe(1);
    // Rejecting stays a person's decision, and a decided document is no longer triaged.
    expect(await codeOf(call(agent, 'documents.reject', { documentId: document.id }, 'mcp'))).toBe(
      'not_found',
    );
    await call(owner, 'documents.reject', { documentId: document.id });
    expect(await codeOf(note({ note: 'late' }))).toBe('bad_request');
  });

  it("undoes a feed's auto-approve opt-in from the change log", async () => {
    const owner = await signUp('autoapprove@example.test');
    const space = await call(owner, 'spaces.create', { name: 'Auto', code: 'AUT' });
    const feed = { kind: 'rss', value: 'https://docs.test/feed.xml', trust: 'primary' };
    const [added] = (await call(owner, 'sources.save', { spaceId: space.id, add: [feed] })).sources;
    expect(added.autoApprove).toBe(false);
    await call(owner, 'sources.save', {
      spaceId: space.id,
      add: [{ ...feed, id: added.id, autoApprove: true }],
    });
    const [last] = await call(owner, 'changes.list', { spaceId: space.id });
    expect(last).toMatchObject({ op: 'sources.save', entity: 'doc_source' });
    await call(owner, 'changes.revert', { changeId: last.id });
    const { sources } = await call(owner, 'sources.list', { spaceId: space.id });
    expect(sources[0]).toMatchObject({ id: added.id, autoApprove: false });
  });

  it("lists a document's jobs and long-polls them with waitSec", async () => {
    const owner = await signUp('jobwait@example.test');
    const agent = { ...owner, via: 'mcp' as const, clientName: 'Agent' };
    const space = await call(owner, 'spaces.create', { name: 'Waits', code: 'WTS' });
    await call(owner, 'sources.save', {
      spaceId: space.id,
      add: [{ kind: 'domain', value: 'docs.test', trust: 'primary' }],
    });
    fixtures.routes.set('docs.test/wait', () => ({ body: ARTICLE }));
    const { document } = await call(agent, 'documents.propose', {
      spaceId: space.id,
      url: fixtures.url('docs.test', '/wait'),
    });
    const other = await call(agent, 'documents.propose', {
      spaceId: space.id,
      url: fixtures.url('docs.test', '/other'),
    });
    const list = (input: Record<string, unknown> = {}) =>
      call(
        agent,
        'jobs.list',
        { spaceId: space.id, documentId: document.id, status: ['queued', 'running'], ...input },
        'mcp',
      );
    const queued = await list();
    expect(queued).toEqual([
      expect.objectContaining({ kind: 'doc_fetch', documentId: document.id, status: 'queued' }),
    ]);
    expect(other.document.id).not.toBe(document.id);

    const t0 = Date.now();
    // The agent's loop: wait until nothing of this document is pending. Each call is woken by a
    // status change (the claim, then the finish), long before waitSec.
    const waitLoop = (async () => {
      for (let i = 0; i < 5; i++) {
        const pending = await list({ waitSec: 30 });
        if (!pending.length) return i;
      }
      return -1;
    })();
    await new Promise((r) => setTimeout(r, 50));
    await drainJobs();
    expect(await waitLoop).toBeGreaterThanOrEqual(0);
    expect(Date.now() - t0).toBeLessThan(10_000);
    // Nothing pending: answers at once.
    const t1 = Date.now();
    expect(await list({ waitSec: 30 })).toEqual([]);
    expect(Date.now() - t1).toBeLessThan(2_000);
    const all = await list({ status: undefined });
    expect(all.map((j: { kind: string }) => j.kind)).toEqual(['doc_fetch']);
    expect(all[0]).toMatchObject({ documentId: document.id, status: 'done' });
  });

  it('adds, updates and removes single allowlist entries (people only)', async () => {
    const owner = await signUp('addremove@example.test');
    const stranger = await signUp('addremove2@example.test');
    const agent = { ...owner, via: 'mcp' as const, clientName: 'Agent' };
    const space = await call(owner, 'spaces.create', { name: 'Add remove', code: 'ADR' });
    const save = (input: Record<string, unknown>, actor = owner, surface: Surface = 'web') =>
      call(actor, 'sources.save', { spaceId: space.id, ...input }, surface);
    const values = (r: { sources: { value: string; trust: string }[] }) =>
      r.sources.map((s) => `${s.value}:${s.trust}`);
    await save({ sources: [{ kind: 'domain', value: 'a.test', trust: 'primary' }] });
    const added = await save({
      add: [{ kind: 'domain', value: 'https://www.b.test/', trust: 'community' }],
    });
    expect(values(added)).toEqual(['a.test:primary', 'b.test:community']);
    const b = added.sources.find((s: { value: string }) => s.value === 'b.test');
    const a = added.sources.find((s: { value: string }) => s.value === 'a.test');
    const entry = { id: b.id, kind: b.kind, value: b.value, trust: b.trust };
    const updated = await save({ add: [{ ...entry, trust: 'reputable' }] });
    expect(values(updated)).toEqual(['a.test:primary', 'b.test:reputable']);
    expect(values(await save({ remove: [a.id] }))).toEqual(['b.test:reputable']);
    // One change per entry touched, nothing for the entries left alone.
    const log = (await call(owner, 'changes.list', { spaceId: space.id })).filter(
      (c: { op: string }) => c.op === 'sources.save',
    );
    expect(log.map((c: { kind: string }) => c.kind)).toEqual([
      'delete',
      'update',
      'create',
      'create',
    ]);

    expect(await codeOf(save({ remove: ['dsr_missing'] }))).toBe('not_found');
    expect(await codeOf(save({ add: [entry], remove: [b.id] }))).toBe('bad_request');
    // Input validation (the RPC and MCP layers answer bad_request).
    await expect(save({ sources: [], remove: [b.id] })).rejects.toThrow(/either sources/);
    expect(await codeOf(save({ remove: [b.id] }, agent, 'mcp'))).toBe('not_found');
    expect(await codeOf(save({ remove: [b.id] }, stranger))).toBe('not_found');
    expect(values(await call(owner, 'sources.list', { spaceId: space.id }))).toEqual([
      'b.test:reputable',
    ]);
  });
});
