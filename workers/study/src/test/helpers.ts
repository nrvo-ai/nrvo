// Shared test helpers: sign-up, op calls through the router, error codes and direct access to an
// object's database. Each test runs on fresh Durable Objects (the pool's isolated storage).

import { env, runInDurableObject } from 'cloudflare:test';
import { ACCOUNT_NAME, objectName, routeOp, upsertUser, users } from '@nrvo/host';
import type { Actor, Db, Surface } from '@nrvo/kernel';
import { count } from 'drizzle-orm';
import { routerEnv } from '../index.ts';

export const account = () => env.ACCOUNT.get(env.ACCOUNT.idFromName(ACCOUNT_NAME));

export const spaceObject = (spaceId: string) =>
  env.SPACE.get(env.SPACE.idFromName(objectName({ kind: 'space', id: spaceId })));

export const teamObject = (teamId: string) =>
  env.TEAM.get(env.TEAM.idFromName(objectName({ kind: 'team', id: teamId })));

/** Run `fn` against team `teamId`'s object database. */
export const inTeam = <T>(teamId: string, fn: (db: Db) => Promise<T>): Promise<T> =>
  runInDurableObject(teamObject(teamId), (obj) => fn(obj.db));

/** Run `fn` against the account object's database. */
export const inAccount = <T>(fn: (db: Db) => Promise<T>): Promise<T> =>
  runInDurableObject(account(), (obj) => fn(obj.db));

/** Run `fn` against space `spaceId`'s object database. */
export const inSpace = <T>(spaceId: string, fn: (db: Db) => Promise<T>): Promise<T> =>
  runInDurableObject(spaceObject(spaceId), (obj) => fn(obj.db));

/** The first account ever becomes an active superadmin: the harness takes that seat first. */
const FIRST_ACCOUNT = 'first@study.test';

export async function signUp(email: string, via: Actor['via'] = 'web'): Promise<Actor> {
  const u = await runInDurableObject(account(), async (obj) => {
    const [{ n }] = (await obj.db.select({ n: count() }).from(users)) as [{ n: number }];
    if (n === 0) await upsertUser(obj.host, { email: FIRST_ACCOUNT, name: 'first' });
    return upsertUser(obj.host, { email, name: email.split('@')[0]! });
  });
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

/** Run op `op` as `actor` through the router, as the Worker's RPC and MCP routes do. */
export const call = (
  actor: Actor,
  op: string,
  input: unknown,
  surface: Surface = 'web',
  // biome-ignore lint/suspicious/noExplicitAny: test helper over every op's output
): Promise<any> => routeOp(routerEnv(env), op, input, actor, surface);

export const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? String(e),
  );

/** Run an internal op in space `spaceId`'s object as the system (what a Workflow step does). */
export async function jobStep<T = unknown>(
  spaceId: string,
  name: string,
  input: unknown,
): Promise<T> {
  return (await spaceObject(spaceId).jobStep(name, input)) as T;
}

export interface SeedSection {
  path: string;
  heading: string;
  text: string;
  level?: number;
  trail?: string[];
}

/**
 * Give an approved document a snapshot with these sections, through the internal ops a fetch
 * Workflow calls (documents.jobFetched, then documents.jobExtracted). Uses the document's queued
 * doc_fetch job (approving queued one). Returns the snapshot id.
 */
export async function seedSnapshot(
  spaceId: string,
  documentId: string,
  opts: { sections: SeedSection[]; title?: string | null; url?: string },
): Promise<string> {
  const { jobs } = await import('../schema/space.ts');
  const { and, eq, inArray } = await import('drizzle-orm');
  const { spaceScopedId } = await import('@nrvo/documents/workers');
  const [job] = await inSpace(spaceId, (db) =>
    db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.documentId, documentId),
          eq(jobs.kind, 'doc_fetch'),
          inArray(jobs.status, ['queued', 'running']),
        ),
      ),
  );
  if (!job) throw new Error(`no doc_fetch job for ${documentId}`);
  let text = '';
  const sections = opts.sections.map((s) => {
    const start = text.length;
    text += `${s.heading}\n${s.text}\n\n`;
    return {
      path: s.path,
      heading: s.heading,
      trail: s.trail ?? [s.heading],
      level: s.level ?? 1,
      start,
      end: text.length,
      page: null,
    };
  });
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const snapshotId = spaceScopedId('dsn', spaceId);
  const fetched = await jobStep<{ extractJobId: string | null; snapshotId: string | null }>(
    spaceId,
    'documents.jobFetched',
    {
      jobId: job.id,
      documentId,
      snapshotId,
      extractJobId: spaceScopedId('job', spaceId),
      objectKey: `spaces/${spaceId}/documents/${documentId}/${snapshotId}.html`,
      meta: {
        finalUrl: opts.url ?? 'https://seed.test/',
        contentType: 'text/html',
        etag: null,
        lastModified: null,
        sizeBytes: bytes.length,
        sha256,
      },
    },
  );
  if (!fetched.extractJobId) throw new Error('jobFetched queued no extraction');
  await jobStep(spaceId, 'documents.jobExtracted', {
    jobId: fetched.extractJobId,
    snapshotId: fetched.snapshotId,
    result: {
      title: opts.title ?? null,
      text,
      sections,
      licence: null,
      extractor: 'documents/2/test',
    },
  });
  return fetched.snapshotId!;
}

/** A Workflow step that runs each step once, at once (Factory's inlineStep): no retries, no sleeps. */
export const inlineStep = {
  do: (async (_name: string, a: unknown, b: unknown) =>
    (typeof a === 'function' ? a : (b as () => unknown))()) as never,
  sleep: async () => {},
};

/** The queued or running jobs of a space, oldest first. */
export async function jobsOf(spaceId: string) {
  const { jobs } = await import('../schema/space.ts');
  const { asc } = await import('drizzle-orm');
  return inSpace(spaceId, (db) => db.select().from(jobs).orderBy(asc(jobs.createdAt)));
}
