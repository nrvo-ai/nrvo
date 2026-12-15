// A desk's analysis runs. runs.start commits a `runs` row (status queued, the current change
// sequence) and leaves `run.start` in the desk's outbox; it never calls the service. After commit
// the desk object delivers it (deliverRunStart): it rebuilds the authored snapshot as of the
// row's sequence and starts the run on the service, idempotently by the row's key. The service
// down: the delivery throws and the outbox retries (the row stays queued, its error says why). The
// service refusing: the row is failed and the outbox moves on. A nightly run (runs.nightly,
// from the desk object's alarm) also carries the key of the night's ingest: its delivery starts
// that ingest, then the run, which waits for it on the service. Run rows are bookkeeping, not
// authored data: no change log, no undo.

import { enqueue, outbox } from '@nrvo/host';
import {
  type Actor,
  type Bus,
  type Ctx,
  type Db,
  defineOp,
  homeOfId,
  newScopedId,
  notFound,
  scopeTopic,
} from '@nrvo/kernel';
import { and, desc, eq, gte, or, sql } from 'drizzle-orm';
import { AnalysisServiceError, analysisService, OPERATOR_FIXES } from '../analysis/client.ts';
import type { Run } from '../analysis/contract.ts';
import type { Env } from '../env.ts';
import type { RunOut } from '../kernel.ts';
import { nightlyIngestKey, nightStart } from '../nightly.ts';
import { currentObject } from '../objects/current.ts';
import { type RunRow, runs } from '../schema/desk.ts';
import { deskRef, preparing, requireDesk } from '../scopes.ts';
import { authoredStateAt, currentSeq } from '../snapshot.ts';

/** The outbox message that sends a run to the service. */
export const RUN_START = 'run.start';

/**
 * Its payload. `ingestKey` (nightly runs only): the ingest to start first, and the run waits for.
 * Messages queued before ingests existed have none, nightly or not.
 */
export interface RunStart {
  runRowId: string;
  ingestKey?: string;
}

/**
 * The run's key on the wire: its row id with every `.` as `_` (the service's keys are
 * `[a-z0-9_]+`). Deterministic, so a delivery sent again starts nothing new.
 */
export const runKey = (rowId: string): string => rowId.replaceAll('.', '_');

const runOut = (deskId: string, r: RunRow): RunOut => ({
  id: r.id,
  deskId,
  scope: r.scope,
  snapshotSeq: r.snapshotSeq,
  serviceRunId: r.serviceRunId,
  status: r.status,
  error: r.error,
  requestedBy: r.requestedBy,
  createdAt: r.createdAt.toISOString(),
});

/** Tell the desk's clients a run changed (after commit: the op's ctx, or the object's bus). */
const runChanged = (to: Pick<Ctx, 'publish'> | Bus, deskId: string, id: string) =>
  to.publish(scopeTopic('desk', deskId), { type: 'invalidate', entity: 'run', id });

async function runRow(db: Db, id: string): Promise<RunRow | undefined> {
  const [row] = await db.select().from(runs).where(eq(runs.id, id));
  return row;
}

/** Insert a queued run as of the desk's current sequence and leave its start in the outbox. */
async function queueRun(
  ctx: Ctx,
  deskId: string,
  scope: RunRow['scope'],
  requestedBy: string,
  ingestKey?: string,
): Promise<RunOut> {
  const [row] = await ctx.db
    .insert(runs)
    .values({
      id: newScopedId('run', deskRef(deskId)),
      scope,
      snapshotSeq: await currentSeq(ctx.db),
      requestedBy,
    })
    .returning();
  const payload: RunStart = { runRowId: row!.id, ...(ingestKey ? { ingestKey } : {}) };
  await enqueue(ctx.db, { kind: RUN_START, payload });
  runChanged(ctx, deskId, row!.id);
  return runOut(deskId, row!);
}

defineOp({
  name: 'runs.start',
  description:
    'Start an analysis run of a desk on the analysis service. scope "full" recomputes everything from the market data the service already has: it never starts a download of new data (a desk in use also gets a full run by itself every weekday at 22:30 UTC, after the US close, and that one first has the service download the day\'s data); scope "authored" reuses the market data of this desk\'s latest finished full run and recomputes only what depends on your authored data (it fails if no full run of this desk has finished yet). The run is computed from the desk\'s authored data (exposures, labels, memberships) as of now: snapshotSeq is the change sequence it captures, and later writes are not in it. Runs are asynchronous: this returns the run at once with status queued; the desk then sends it to the service, retrying while the service is unreachable, and it becomes started (serviceRunId set) or failed (error says why). Poll runs_get(id) to follow it. In this version a run computes no analysis yet: it reports only orphans (entity ids in your exposures and memberships the service cannot resolve) and provenance (runId, snapshotSeq). Not in the change log: a run request cannot be undone.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  async run(ctx, input) {
    await requireDesk(ctx, input.deskId, 'write');
    return queueRun(ctx, input.deskId, input.scope, ctx.actor.user.id);
  },
});

// The kernel keeps internal ops apart from client ones, so the alarm's start is its own op.
defineOp({
  name: 'runs.nightly',
  description:
    "Server only (the desk object's own alarm, 22:30 UTC on weekdays, as the system): a full run of desk deskId for the night of UTC date night (YYYY-MM-DD), requested by system:nightly. Its delivery first starts the service's ingest nightly_<yyyymmdd> (a download of market data; every desk names the same one, so it happens once) and the run waits on the service until that ingest has finished, whatever its result. Calling it again for the same night returns that night's run; while an earlier full run the system requested is still queued (the service down), returns that run instead of queuing another.",
  kind: 'write',
  surfaces: ['internal'],
  home: ({ deskId }) => deskRef(deskId),
  async run(ctx, input) {
    // The system has no role: it acts on the desk object it runs in, and only there.
    if (ctx.actor.via !== 'system' || currentObject().self?.id !== input.deskId)
      throw notFound('Desk');
    // After an outage one waiting full run is enough, and a night asked for twice (the object died
    // before noting it was done) has its run already.
    const [existing] = await ctx.db
      .select()
      .from(runs)
      .where(
        and(
          or(eq(runs.status, 'queued'), gte(runs.createdAt, nightStart(input.night))),
          eq(runs.scope, 'full'),
          sql`${runs.requestedBy} like 'system:%'`,
        ),
      )
      .orderBy(desc(runs.createdAt), desc(sql`rowid`))
      .limit(1);
    if (existing) return runOut(input.deskId, existing);
    return queueRun(
      ctx,
      input.deskId,
      'full',
      `system:${ctx.actor.clientName}`,
      nightlyIngestKey(input.night),
    );
  },
});

defineOp({
  name: 'runs.list',
  description:
    "A desk's analysis runs, newest first (at most limit, default 20): id, scope (full or authored), snapshotSeq (the change sequence of the authored data it is computed from), status (queued: not yet accepted by the analysis service; started: accepted, serviceRunId set; failed: refused, error says why), error, requestedBy (a user id, or system:nightly for the weekday full run) and createdAt. runs_get(id) adds the service's own status and the run's orphans.",
  kind: 'read',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  async run(ctx, input) {
    await requireDesk(ctx, input.deskId, 'read');
    const rows = await ctx.db
      .select()
      .from(runs)
      .orderBy(desc(runs.createdAt), desc(sql`rowid`))
      .limit(input.limit);
    return rows.map((r) => runOut(input.deskId, r));
  },
});

defineOp({
  name: 'runs.get',
  description:
    "One analysis run of a desk (id from runs_start or runs_list): { run, service, serviceError, delivery }. run is the desk's record (status queued, started or failed, as in runs_list). service is the analysis service's run once started: runId, status (queued, running, done, failed), startedAt, finishedAt, error, baseRunId, snapshotAt (when the authored data it is built from was taken) and orphans [{ source: exposure|membership, id: your exposure's or membership's id, entityId: the id the service cannot resolve }]; null before the run started. When the service cannot be reached, service is null and serviceError says why (the run itself is unaffected). A queued run waiting for the service has run.error set to the last failed attempt and delivery { attempts, nextAttemptAt } (retries back off up to 10 minutes apart).",
  kind: 'read',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  // The service is asked before the transaction (an op's run awaits only the desk's storage).
  async prepare(
    actor: Actor,
    input,
  ): Promise<{ service: Run | null; serviceError: string | null }> {
    const scope = preparing(actor);
    await requireDesk(scope, input.deskId, 'read');
    const row = await runRow(scope.db, input.id);
    if (!row?.serviceRunId) return { service: null, serviceError: null };
    try {
      return {
        service: await analysisService(currentObject().env).getRun(row.serviceRunId),
        serviceError: null,
      };
    } catch (e) {
      if (!(e instanceof AnalysisServiceError)) throw e;
      return { service: null, serviceError: e.message };
    }
  },
  async run(ctx, input, asked) {
    await requireDesk(ctx, input.deskId, 'read');
    const row = await runRow(ctx.db, input.id);
    if (!row) throw notFound('Run');
    let delivery: { attempts: number; nextAttemptAt: string } | null = null;
    if (row.status === 'queued') {
      const [msg] = await ctx.db
        .select({ attempts: outbox.attempts, nextAt: outbox.nextAt })
        .from(outbox)
        .where(
          and(
            eq(outbox.kind, RUN_START),
            sql`json_extract(${outbox.payload}, '$.runRowId') = ${row.id}`,
          ),
        );
      if (msg)
        delivery = { attempts: msg.attempts, nextAttemptAt: new Date(msg.nextAt).toISOString() };
    }
    // A run that started after prepare looked has no service answer yet: the next call has it.
    return {
      run: runOut(input.deskId, row),
      service: asked.service?.runId === row.serviceRunId ? asked.service : null,
      serviceError: asked.serviceError,
      delivery,
    };
  },
});

/**
 * The desk object's delivery of `run.start` (after commit, from the outbox): send the authored
 * snapshot as of the row's sequence to the service; for a nightly run, start its night's ingest
 * first (both calls are retried together). A transient failure, a refused signature, a missing
 * secret or any other error is noted on the row and thrown (the outbox retries); any other refusal
 * fails the row and returns (the outbox moves on).
 * Idempotent: a row no longer queued is not sent again, and the service starts one ingest and
 * one run per key.
 */
export async function deliverRunStart(
  o: { env: Env; db: Db; bus: Bus },
  payload: RunStart,
): Promise<void> {
  const row = await runRow(o.db, payload.runRowId);
  const desk = homeOfId(payload.runRowId);
  if (row?.status !== 'queued' || desk?.kind !== 'desk') return;
  const queued = and(eq(runs.id, row.id), eq(runs.status, 'queued'));
  try {
    const service = analysisService(o.env);
    const ingestKey = payload.ingestKey ?? null;
    // First: the service refuses a run that waits for an ingest it does not know.
    if (ingestKey) await service.startIngest({ key: ingestKey });
    const started = await service.startRun({
      key: runKey(row.id),
      owner: desk.id,
      scope: row.scope,
      afterIngest: ingestKey,
      snapshot: await authoredStateAt(o.db, row.snapshotSeq),
    });
    await o.db
      .update(runs)
      .set({ serviceRunId: started.runId, status: 'started', error: null })
      .where(queued);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof AnalysisServiceError && e.permanent && !OPERATOR_FIXES.has(e.code)) {
      await o.db.update(runs).set({ status: 'failed', error: message }).where(queued);
    } else {
      // Retried: the row says why it waits (runs_get), whatever failed.
      await o.db.update(runs).set({ error: message }).where(queued);
      runChanged(o.bus, desk.id, row.id);
      throw e;
    }
  }
  runChanged(o.bus, desk.id, row.id);
}
