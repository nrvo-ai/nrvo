// Study as the host of the documents module on Workers (@nrvo/documents/workers): space access,
// realtime, the space's job queue and Study's approval rule for agents. Jobs are rows of the
// space's `jobs` table; each one starts after commit through the outbox (`job.start`, delivered
// by SpaceObject as a Workflow), so a crash between the commit and the start cannot lose it.

import {
  type ApprovalCandidate,
  configureDocumentsWorkers,
  type DocumentJobKind,
  documentChangeEntities,
  entryScope,
  spaceScopedId,
} from '@nrvo/documents/workers';
import { enqueue } from '@nrvo/host';
import {
  type ChangeEntity,
  type Ctx,
  homeOfId,
  registerChangeEntity,
  scopeTopic,
} from '@nrvo/kernel';
import { and, eq, gt, inArray } from 'drizzle-orm';
import { jobs } from './schema/space.ts';
import { requireSpace } from './scopes.ts';

/** The outbox message that starts a job's Workflow (SpaceObject.deliver). */
export interface JobStart {
  jobId: string;
  kind: DocumentJobKind;
  spaceId: string;
  documentId?: string;
  sourceId?: string;
}

/** Tell the space's clients something changed (after commit). */
export const invalidate = (
  ctx: Pick<Ctx, 'publish'>,
  spaceId: string,
  entity: string,
  id?: string,
) => ctx.publish(scopeTopic('space', spaceId), { type: 'invalidate', entity, id });

/**
 * Study's approval rule for an agent's (MCP) proposal, as on Postgres (apps/study/server/src/
 * hosts.ts agentApproval): approved at once only when a primary or reputable `domain` entry
 * names the URL explicitly (its own host, a `*.` entry's subdomain, or a page under a path
 * entry). A subdomain of a plain entry waits for a person. People and feeds keep the default.
 */
export async function agentApproval(
  _ctx: unknown,
  c: ApprovalCandidate,
): Promise<'approved' | 'proposed' | undefined> {
  if (c.via !== 'mcp') return undefined;
  const explicit = c.sources.some((s) => {
    if (s.kind !== 'domain' || (s.trust !== 'primary' && s.trust !== 'reputable')) return false;
    const scope = entryScope(c.url, s.value);
    return scope === 'domain' || scope === 'path';
  });
  return explicit ? 'approved' : 'proposed';
}

/**
 * A queued or running job not updated for this long is stuck (its Workflow was lost, or could
 * not reach the space): it blocks nothing, and the space's alarm fails it (jobs.reap). Longer
 * than a fetch's worst case with every retry (about 25 minutes).
 */
export const STUCK_AFTER_MS = 30 * 60_000;

configureDocumentsWorkers({
  async requireSpace(ctx, spaceId, need) {
    const { space } = await requireSpace(ctx, spaceId, need);
    return { teamId: space.teamId };
  },
  publish(ctx, spaceId, change) {
    invalidate(ctx, spaceId, change.entity, change.id);
  },
  async startJob(ctx, job, opts) {
    const id = opts?.id ?? spaceScopedId('job', job.spaceId);
    const [made] = await ctx.db
      .insert(jobs)
      .values({
        id,
        kind: job.kind,
        documentId: job.documentId ?? null,
        sourceId: job.sourceId ?? null,
        status: opts?.running ? 'running' : 'queued',
        updatedAt: new Date(),
      })
      .onConflictDoNothing()
      .returning({ id: jobs.id });
    // Made before (a Workflow step run again): it is running or started already.
    if (!made) return id;
    if (!opts?.running) {
      const start: JobStart = { jobId: id, ...job };
      await enqueue(ctx.db, { kind: 'job.start', payload: start });
    }
    invalidate(ctx, job.spaceId, 'job', id);
    return id;
  },
  async updateJob(ctx, jobId, patch) {
    const [row] = await ctx.db
      .update(jobs)
      .set({
        ...patch,
        ...(patch.error ? { error: patch.error.slice(0, 1000) } : {}),
        updatedAt: new Date(),
      })
      .where(eq(jobs.id, jobId))
      .returning({ id: jobs.id });
    const home = row ? homeOfId(jobId) : null;
    if (home) invalidate(ctx, home.id, 'job', jobId);
  },
  async hasActiveJob(ctx, q) {
    const [row] = await ctx.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          inArray(jobs.kind, q.kinds),
          inArray(jobs.status, ['queued', 'running']),
          gt(jobs.updatedAt, new Date(Date.now() - STUCK_AFTER_MS)),
          q.documentId ? eq(jobs.documentId, q.documentId) : undefined,
          q.sourceId ? eq(jobs.sourceId, q.sourceId) : undefined,
        ),
      )
      .limit(1);
    return !!row;
  },
  approvalPolicy: agentApproval,
});

for (const [name, def] of Object.entries(documentChangeEntities))
  registerChangeEntity(name as ChangeEntity, def);
