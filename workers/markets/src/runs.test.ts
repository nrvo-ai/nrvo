// Runs: runs.start commits a queued row and leaves `run.start` in the desk's outbox; the outbox
// sends the authored snapshot as of the row's sequence to the service (retried while it is down,
// failed when it refuses), and the nightly cron starts a full run on every desk in the account's
// index. The outbox is driven by hand: its backoff is skipped and the desk's alarm run.

import {
  createExecutionContext,
  createScheduledController,
  env,
  runDurableObjectAlarm,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { outbox } from '@nrvo/host';
import type { Actor } from '@nrvo/kernel';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type AnalysisService,
  AnalysisServiceError,
  isWireId,
  setAnalysisServiceForTests,
} from './analysis/client.ts';
import type { Run, RunRequest } from './analysis/contract.ts';
import worker from './index.ts';
import { runKey } from './ops/runs.ts';
import { authoredStateAt, currentSeq } from './snapshot.ts';
import {
  account,
  call,
  codeOf,
  deskObject,
  FIXTURE_IDS,
  fixtureAnalysis,
  inDesk,
  personalDesk,
  signUp,
} from './test/helpers.ts';

const ZIM = FIXTURE_IDS.ZIM!;
const WMT = FIXTURE_IDS.WMT!;
const PPI = FIXTURE_IDS['Freight PPI']!;

/** A fake service that records every startRun and answers as `mode` says. */
function recordingService() {
  const s = {
    mode: 'up' as 'up' | 'down' | 'refuse' | 'badsig',
    requests: [] as RunRequest[],
    runs: new Map<string, Run>(),
    service: null as unknown as AnalysisService,
  };
  s.service = {
    ...fixtureAnalysis(),
    async startRun(req) {
      s.requests.push(req);
      if (s.mode === 'down')
        throw new AnalysisServiceError(
          'unreachable',
          'The analysis service is unreachable.',
          false,
        );
      if (s.mode === 'refuse')
        throw new AnalysisServiceError('no_base_run', 'No done full run to build on.', true);
      if (s.mode === 'badsig')
        throw new AnalysisServiceError(
          'bad_signature',
          "The analysis service refused this server's signature (ANALYSIS_SECRET differs).",
          true,
        );
      const runId = `r_${s.runs.size + 1}`;
      const run: Run = {
        runId,
        key: req.key,
        owner: req.owner,
        scope: req.scope,
        baseRunId: null,
        snapshotSeq: req.snapshot.seq,
        snapshotAt: req.snapshot.at,
        status: 'queued',
        startedAt: '2026-12-15T22:30:00.000Z',
        finishedAt: null,
        error: null,
        orphans: [],
      };
      s.runs.set(runId, run);
      return run;
    },
    async getRun(runId) {
      if (s.mode === 'down')
        throw new AnalysisServiceError(
          'unreachable',
          'The analysis service is unreachable.',
          false,
        );
      const run = s.runs.get(runId);
      if (!run) throw new AnalysisServiceError('unknown_run', 'unknown run', true);
      return run;
    },
  };
  return s;
}

/** The outbox's warning on a failed delivery (asserted, and kept out of the test output). */
const quietRetries = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

let svc: ReturnType<typeof recordingService>;
beforeEach(() => {
  svc = recordingService();
  setAnalysisServiceForTests(svc.service);
});

const exposure = (deskId: string, over: Record<string, unknown> = {}) => ({
  deskId,
  fromId: PPI,
  toId: ZIM,
  kind: 'input_cost',
  effect: 'negative',
  strength: 0.7,
  citationDate: '2026-11-30',
  citations: [],
  ...over,
});

async function setup() {
  const me: Actor = await signUp(
    `runs${Math.random().toString(36).slice(2, 8)}@markets.test`,
    'mcp',
  );
  const deskId = await personalDesk(me);
  return { me, deskId, c: (op: string, input: unknown) => call(me, op, input, 'mcp') };
}

/** Skip the outbox's backoff and fire the desk's alarm, as its retry would. */
async function retryOutbox(deskId: string) {
  await inDesk(deskId, (db) => db.update(outbox).set({ nextAt: 0 }));
  expect(await runDurableObjectAlarm(deskObject(deskId))).toBe(true);
}

const outboxOf = (deskId: string) => inDesk(deskId, (db) => db.select().from(outbox));

describe('runs', () => {
  it('the run key is the row id on the wire', () => {
    const id = 'run_desk.team_0123456789abcd.efghjkmnpqrstv';
    expect(runKey(id)).toBe('run_desk_team_0123456789abcd_efghjkmnpqrstv');
    expect(isWireId(runKey(id))).toBe(true);
  });

  it('runs.start sends the snapshot as of its sequence', async () => {
    const { deskId, c } = await setup();
    await c('exposures.upsert', exposure(deskId));
    const seq = await inDesk(deskId, (db) => currentSeq(db));
    const warn = quietRetries();
    svc.mode = 'down';
    const row = await c('runs.start', { deskId, scope: 'full' });
    expect(row).toMatchObject({ deskId, scope: 'full', snapshotSeq: seq, status: 'queued' });
    // Not in the change log: a run request is not undoable.
    expect(await inDesk(deskId, (db) => currentSeq(db))).toBe(seq);
    // A write after the start is not in the run's snapshot.
    await c('exposures.upsert', exposure(deskId, { fromId: ZIM, toId: WMT }));
    svc.mode = 'up';
    await retryOutbox(deskId);
    expect(warn).toHaveBeenCalledWith('outbox: delivering run.start failed (attempt 1)');

    const sent = svc.requests.at(-1)!;
    expect(sent.key).toBe(runKey(row.id));
    expect(sent.owner).toBe(deskId);
    expect(sent.scope).toBe('full');
    expect(sent.snapshot.seq).toBe(row.snapshotSeq);
    expect(sent.snapshot.exposures.map((e) => e.toId)).toEqual([ZIM]);
    expect(sent.snapshot).toEqual(await inDesk(deskId, (db) => authoredStateAt(db, seq)));
    const got = await c('runs.get', { deskId, id: row.id });
    expect(got.run).toMatchObject({
      id: row.id,
      status: 'started',
      serviceRunId: 'r_1',
      error: null,
    });
    expect(got.service).toMatchObject({
      runId: 'r_1',
      key: runKey(row.id),
      owner: deskId,
      status: 'queued',
    });
    expect(await outboxOf(deskId)).toEqual([]);

    const other = await signUp('runs-other@markets.test', 'mcp');
    expect(await codeOf(call(other, 'runs.get', { deskId, id: row.id }, 'mcp'))).toBe('not_found');
    expect(await codeOf(call(other, 'runs.start', { deskId, scope: 'full' }, 'mcp'))).toBe(
      'not_found',
    );
  });

  it('a run waits while the service is down', async () => {
    const { deskId, c } = await setup();
    const warn = quietRetries();
    svc.mode = 'down';
    const row = await c('runs.start', { deskId, scope: 'full' });
    expect(row.status).toBe('queued');
    expect(warn).toHaveBeenCalledWith('outbox: delivering run.start failed (attempt 1)');

    const waiting = await c('runs.get', { deskId, id: row.id });
    expect(waiting.run.status).toBe('queued');
    expect(waiting.run.error).toMatch(/unreachable/);
    expect(waiting.service).toBeNull();
    expect(waiting.delivery).toMatchObject({ attempts: 1 });
    expect(Date.parse(waiting.delivery.nextAttemptAt)).toBeGreaterThan(Date.now());
    expect((await c('runs.list', { deskId })).map((r: { status: string }) => r.status)).toEqual([
      'queued',
    ]);

    svc.mode = 'up';
    await retryOutbox(deskId);
    const started = await c('runs.get', { deskId, id: row.id });
    expect(started.run).toMatchObject({ status: 'started', serviceRunId: 'r_1', error: null });
    expect(started.delivery).toBeNull();
    expect(started.service.status).toBe('queued');

    // The service unreachable again: runs.get still answers, saying why the service part is missing.
    svc.mode = 'down';
    const blind = await c('runs.get', { deskId, id: row.id });
    expect(blind.run.status).toBe('started');
    expect(blind.service).toBeNull();
    expect(blind.serviceError).toMatch(/unreachable/);
  });

  it('a refused run is failed, not retried', async () => {
    const { deskId, c } = await setup();
    svc.mode = 'refuse';
    const row = await c('runs.start', { deskId, scope: 'authored' });
    const got = await c('runs.get', { deskId, id: row.id });
    expect(got.run).toMatchObject({
      status: 'failed',
      error: 'No done full run to build on.',
      serviceRunId: null,
    });
    expect(got.service).toBeNull();
    expect(got.delivery).toBeNull();
    expect(await outboxOf(deskId)).toEqual([]);
    expect(svc.requests).toHaveLength(1);
  });

  it('a refused signature leaves the run queued until the secret is fixed', async () => {
    const { deskId, c } = await setup();
    const warn = quietRetries();
    svc.mode = 'badsig';
    const row = await c('runs.start', { deskId, scope: 'full' });
    const waiting = await c('runs.get', { deskId, id: row.id });
    expect(waiting.run.status).toBe('queued');
    expect(waiting.run.error).toMatch(/signature/);
    expect(waiting.delivery).toMatchObject({ attempts: 1 });
    expect(warn).toHaveBeenCalledWith('outbox: delivering run.start failed (attempt 1)');

    svc.mode = 'up';
    await retryOutbox(deskId);
    const started = await c('runs.get', { deskId, id: row.id });
    expect(started.run).toMatchObject({ status: 'started', serviceRunId: 'r_1', error: null });
  });

  it('a delivery that fails outside the service says why', async () => {
    const { deskId, c } = await setup();
    const warn = quietRetries();
    svc.service.startRun = async () => {
      throw new Error('snapshot could not be built');
    };
    const row = await c('runs.start', { deskId, scope: 'full' });
    const got = await c('runs.get', { deskId, id: row.id });
    expect(got.run).toMatchObject({ status: 'queued', error: 'snapshot could not be built' });
    expect(warn).toHaveBeenCalled();
  });

  it('the nightly run is not queued twice while one waits', async () => {
    const { deskId, c } = await setup();
    await c('runs.list', { deskId });
    quietRetries();
    svc.mode = 'down';
    const nightly = async () => {
      const ctx = createExecutionContext();
      await worker.scheduled(createScheduledController({ cron: '30 22 * * 1-5' }), env, ctx);
      await waitOnExecutionContext(ctx);
    };
    await nightly();
    await nightly();
    // A person's queued run does not stand in for the nightly one.
    await c('runs.start', { deskId, scope: 'full' });
    const waiting = await c('runs.list', { deskId });
    expect(
      waiting.map((r: { requestedBy: string }) => r.requestedBy.startsWith('system:')),
    ).toEqual([false, true]);

    svc.mode = 'up';
    await retryOutbox(deskId);
    await nightly();
    const after = await c('runs.list', { deskId });
    expect(after).toHaveLength(3);
    expect(after[0]).toMatchObject({ requestedBy: 'system:nightly', status: 'started' });
  });

  it('scheduled starts a full run per desk', async () => {
    const a = await setup();
    const b = await setup();
    const idle = await setup();
    // A desk joins the account's index on its first op.
    await a.c('changes.list', { deskId: a.deskId });
    await b.c('runs.list', { deskId: b.deskId });
    expect((await account().desks()).sort()).toEqual([a.deskId, b.deskId].sort());

    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: '30 22 * * 1-5' }), env, ctx);
    await waitOnExecutionContext(ctx);

    for (const { deskId, c } of [a, b]) {
      const list = await c('runs.list', { deskId });
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({
        scope: 'full',
        status: 'started',
        requestedBy: 'system:nightly',
      });
    }
    expect(svc.requests.map((r) => r.scope)).toEqual(['full', 'full']);
    // Each desk's run is its own on the service.
    expect(svc.requests.map((r) => r.owner).sort()).toEqual([a.deskId, b.deskId].sort());
    expect(await account().desks()).not.toContain(idle.deskId);
  });
});
