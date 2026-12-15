// Runs: runs.start commits a queued row and leaves `run.start` in the desk's outbox; the outbox
// sends the authored snapshot as of the row's sequence to the service (retried while it is down,
// failed when it refuses), and the desk's own alarm starts a full run every weekday night, after the
// night's ingest. The outbox is driven by hand: its backoff is skipped and the desk's alarm run.

import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { outbox } from '@nrvo/host';
import type { Actor } from '@nrvo/kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type AnalysisService,
  AnalysisServiceError,
  isWireId,
  setAnalysisServiceForTests,
} from './analysis/client.ts';
import type { Ingest, Run, RunRequest } from './analysis/contract.ts';
import { runKey } from './ops/runs.ts';
import { authoredStateAt, currentSeq } from './snapshot.ts';
import {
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

/** A fake service that records every start and answers as `mode` says; idempotent by key. */
function recordingService() {
  const s = {
    mode: 'up' as 'up' | 'down' | 'refuse' | 'badsig',
    requests: [] as RunRequest[],
    runs: new Map<string, Run>(),
    /** The keys of the ingests started. */
    ingests: new Set<string>(),
    /** Every start that got through or not, in order. */
    calls: [] as string[],
    service: null as unknown as AnalysisService,
  };
  s.service = {
    ...fixtureAnalysis(),
    async startIngest(req) {
      s.calls.push(`ingest ${req.key}`);
      if (s.mode === 'down')
        throw new AnalysisServiceError(
          'unreachable',
          'The analysis service is unreachable.',
          false,
        );
      s.ingests.add(req.key);
      const ingest: Ingest = {
        ingestId: `i_${req.key}`,
        key: req.key,
        status: 'queued',
        requestedAt: '2026-12-15T22:30:00.000Z',
        startedAt: null,
        finishedAt: null,
        sources: [],
      };
      return ingest;
    },
    async startRun(req) {
      s.requests.push(req);
      s.calls.push(`run after ${req.afterIngest}`);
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
      const known = [...s.runs.values()].find((r) => r.key === req.key);
      if (known) return known;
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
});

describe('nightly', () => {
  // Wednesday 2030-01-02: ahead of the real clock, so no alarm set here fires by itself.
  const WED = '2030-01-02';
  const at = (day: string, time = '22:30') => Date.parse(`${day}T${time}:00.000Z`);
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: at(WED, '10:00') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const alarmOf = (deskId: string) =>
    runInDurableObject(deskObject(deskId), (_obj, state) => state.storage.getAlarm());
  /** Set the clock and fire the desk's alarm. */
  const wake = async (deskId: string, now: number) => {
    vi.setSystemTime(now);
    expect(await runDurableObjectAlarm(deskObject(deskId))).toBe(true);
  };

  it("the first op arms the desk's alarm for the next weekday night", async () => {
    const { deskId, c } = await setup();
    await c('runs.list', { deskId });
    expect(await alarmOf(deskId)).toBe(at(WED));
    // A later op does not move it.
    vi.setSystemTime(at(WED, '15:00'));
    await c('runs.list', { deskId });
    expect(await alarmOf(deskId)).toBe(at(WED));
  });

  it('a desk from before the nightly alarm is armed by its next op, also one that fails', async () => {
    const { deskId, c } = await setup();
    await runInDurableObject(deskObject(deskId), (_obj, state) =>
      state.storage.put('markets:indexed', true),
    );
    expect(await codeOf(c('runs.get', { deskId, id: 'nope' }))).toBe('not_found');
    expect(await alarmOf(deskId)).toBe(at(WED));
  });

  it('starts the ingest, then the run that waits for it, and skips weekends', async () => {
    const { deskId, c } = await setup();
    vi.setSystemTime(at('2030-01-04', '10:00'));
    await c('runs.list', { deskId });
    await wake(deskId, at('2030-01-04'));
    expect(svc.calls).toEqual(['ingest nightly_20300104', 'run after nightly_20300104']);
    expect(svc.requests[0]).toMatchObject({ owner: deskId, scope: 'full' });
    expect(await c('runs.list', { deskId })).toMatchObject([
      { scope: 'full', status: 'started', requestedBy: 'system:nightly' },
    ]);
    // Friday's night is followed by Monday's.
    expect(await alarmOf(deskId)).toBe(at('2030-01-07'));
  });

  it('desks share one ingest', async () => {
    const a = await setup();
    const b = await setup();
    for (const { deskId, c } of [a, b]) await c('runs.list', { deskId });
    for (const { deskId } of [a, b]) await wake(deskId, at(WED));
    expect([...svc.ingests]).toEqual(['nightly_20300102']);
    // Each desk's run is its own on the service.
    expect(svc.requests.map((r) => r.owner)).toEqual([a.deskId, b.deskId]);
  });

  it('nights missed while the object slept run once, for the latest', async () => {
    const { deskId, c } = await setup();
    await c('runs.list', { deskId });
    // Wednesday, Thursday and Friday passed; it wakes on Sunday.
    await wake(deskId, at('2030-01-06', '09:00'));
    expect(svc.calls).toEqual(['ingest nightly_20300104', 'run after nightly_20300104']);
    expect(await alarmOf(deskId)).toBe(at('2030-01-07'));
  });

  it('a nightly that fails to start is tried again in 10 minutes', async () => {
    const { deskId, c } = await setup();
    await c('runs.list', { deskId });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runInDurableObject(deskObject(deskId), (obj) => {
      vi.spyOn(obj, 'runSystemOp').mockResolvedValueOnce({
        ok: false,
        error: { code: 'internal', message: 'storage failed' },
      });
    });
    await wake(deskId, at(WED));
    expect(error).toHaveBeenCalledWith('alarm:', expect.stringMatching(/storage failed/));
    expect(svc.calls).toEqual([]);
    expect(await alarmOf(deskId)).toBe(at(WED, '22:40'));

    await wake(deskId, at(WED, '22:40'));
    expect(svc.calls).toEqual(['ingest nightly_20300102', 'run after nightly_20300102']);
    expect(await alarmOf(deskId)).toBe(at('2030-01-03'));
  });

  it('a night asked for twice has one run', async () => {
    const { deskId, c } = await setup();
    await c('runs.list', { deskId });
    await wake(deskId, at(WED));
    const again = await runInDurableObject(deskObject(deskId), (obj) =>
      obj.runSystemOp(
        { kind: 'desk', id: deskId },
        'runs.nightly',
        { deskId, night: WED },
        'nightly',
      ),
    );
    expect(again).toMatchObject({ ok: true, data: { status: 'started' } });
    expect(await c('runs.list', { deskId })).toHaveLength(1);
  });

  it("another system run of the desk does not stand in for the night's", async () => {
    const { deskId, c } = await setup();
    await c('runs.list', { deskId });
    const start = (client: string) =>
      runInDurableObject(deskObject(deskId), (obj) =>
        obj.runSystemOp(
          { kind: 'desk', id: deskId },
          'runs.nightly',
          { deskId, night: WED },
          client,
        ),
      );
    vi.setSystemTime(at(WED));
    expect(await start('repair')).toMatchObject({ ok: true });
    await wake(deskId, at(WED));
    const rows = await c('runs.list', { deskId });
    expect(rows.map((r: { requestedBy: string }) => r.requestedBy).sort()).toEqual([
      'system:nightly',
      'system:repair',
    ]);
  });

  it('the service down, then up: one ingest and one run, whatever nights passed', async () => {
    const { deskId, c } = await setup();
    await c('runs.list', { deskId });
    quietRetries();
    svc.mode = 'down';
    await wake(deskId, at(WED));
    const [waiting] = await c('runs.list', { deskId });
    expect(waiting).toMatchObject({ status: 'queued', error: expect.stringMatching(/unreach/) });
    await wake(deskId, at('2030-01-03'));
    expect(await c('runs.list', { deskId })).toHaveLength(1);
    // A person's queued run does not stand in for the nightly one, and starts no ingest.
    await c('runs.start', { deskId, scope: 'full' });

    svc.mode = 'up';
    svc.calls.length = 0;
    await retryOutbox(deskId);
    expect(svc.calls).toEqual([
      'ingest nightly_20300102',
      'run after nightly_20300102',
      'run after null',
    ]);
    expect(svc.runs.size).toBe(2);
    expect(await outboxOf(deskId)).toEqual([]);

    await wake(deskId, at('2030-01-04'));
    expect(await c('runs.list', { deskId })).toHaveLength(3);
  });

  it('a nightly queued before ingests existed is still delivered', async () => {
    const { deskId, c } = await setup();
    await c('runs.list', { deskId });
    quietRetries();
    svc.mode = 'down';
    await wake(deskId, at(WED));
    const [row] = await c('runs.list', { deskId });
    await inDesk(deskId, (db) =>
      db.update(outbox).set({ payload: JSON.stringify({ runRowId: row.id }) }),
    );
    svc.mode = 'up';
    svc.calls.length = 0;
    await retryOutbox(deskId);
    expect(svc.calls).toEqual(['run after null']);
    expect((await c('runs.list', { deskId }))[0]).toMatchObject({ status: 'started' });
  });
});
