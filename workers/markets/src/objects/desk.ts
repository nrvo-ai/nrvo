// The desk object: one per team (ref `{ kind: 'desk', id: teamId }`, named `desk:<teamId>`),
// holding the team's authored market data (exposures, labels, memberships, notes), its change
// log and its analysis runs. It starts on the first op that names it; there is no create. The
// desk ops run here (src/ops/). Its outbox carries what it owes after commit: `desk.indexed`
// (once, on its first op: the account object's index of desks) and `run.start` (a run to send to
// the analysis service, src/ops/runs.ts). Its own alarm starts the nightly full run, 22:30 UTC on
// weekdays.

import { enqueue, type OpOutcome, objectName, ScopedObjectBase } from '@nrvo/host';
import type { Actor, ObjectRef, Surface, TeamRole } from '@nrvo/kernel';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../../drizzle/desk/migrations.js';
import type { Env } from '../env.ts';
import { latestNight, nextNight, nightDate } from '../nightly.ts';
import '../ops/index.ts';
import { deliverRunStart, RUN_START, type RunStart } from '../ops/runs.ts';
import { withCurrentObject } from './current.ts';
import { accountObject } from './stubs.ts';

/** The storage key set once the desk has reported itself to the account's index. */
const INDEXED_KEY = 'markets:indexed';

/** The storage key of when the nightly is next due (ms): the next night, or a failed one's retry. */
const NIGHTLY_KEY = 'markets:nightlyAt';

/** How long after a nightly that failed to start it is tried again. */
const NIGHTLY_RETRY_MS = 10 * 60_000;

/** How long before the alarm delivers a report an op left behind (the base's guard). */
const REPORT_GUARD_MS = 30_000;

export class DeskObject extends ScopedObjectBase<Env> {
  /** Whether #firstOp is known to have nothing left to do (in memory; the truth is storage). */
  #started = false;

  migrate(): Promise<void> {
    return migrate(this.db as never, migrations);
  }

  /** Desk ops run with this object's env, db, ref and the caller's role at hand. */
  override async runOp(
    self: ObjectRef,
    name: string,
    input: unknown,
    actor: Actor,
    role: TeamRole,
    surface: Surface,
  ): Promise<OpOutcome> {
    await this.#firstOp(self);
    return withCurrentObject({ env: this.env, db: this.db, role, self }, () =>
      super.runOp(self, name, input, actor, role, surface),
    );
  }

  /** Internal ops run as the system the same way, with no role (runs.nightly). */
  override runSystemOp(
    self: ObjectRef,
    name: string,
    input: unknown,
    clientName: string,
  ): Promise<OpOutcome> {
    return withCurrentObject({ env: this.env, db: this.db, role: null, self }, () =>
      super.runSystemOp(self, name, input, clientName),
    );
  }

  /**
   * On the desk's first op, queue its report to the account's index (`desk.indexed`), once. The
   * op's own delivery sends it; should the op fail, the alarm does. A report queued twice (a crash
   * before the flag) is harmless: the index is idempotent. Also set when its first nightly is due;
   * a desk older than the nightly alarm gets that on its first op since.
   */
  async #firstOp(self: ObjectRef): Promise<void> {
    if (this.#started) return;
    const named = (this.ctx.id as { name?: string }).name;
    // A ref this object would refuse (the base answers not_found) starts nothing.
    if (self.kind !== 'desk' || (named !== undefined && named !== objectName(self))) return;
    if (!(await this.ctx.storage.get<boolean>(INDEXED_KEY))) {
      await enqueue(this.db, { kind: 'desk.indexed', payload: { deskId: self.id } });
      await this.ctx.storage.put(INDEXED_KEY, true);
      if ((await this.ctx.storage.getAlarm()) === null)
        await this.ctx.storage.setAlarm(Date.now() + REPORT_GUARD_MS);
    }
    if ((await this.ctx.storage.get<number>(NIGHTLY_KEY)) === undefined) {
      const at = nextNight(Date.now());
      await this.ctx.storage.put(NIGHTLY_KEY, at);
      // The base arms it after the op (ownAlarmAt), but only if the op succeeds.
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(at);
    }
    this.#started = true;
  }

  /** When the nightly is next due: stored, so it does not move with the clock after every op. */
  protected override async ownAlarmAt(): Promise<number | null> {
    return (await this.ctx.storage.get<number>(NIGHTLY_KEY)) ?? null;
  }

  /**
   * Start the nightly run when it is due: once, for the latest night, however many the object
   * slept through. The retry is stored before the try, so a failure of any kind (a crash too)
   * waits for it; runs.nightly starts one run per night, so a retry never adds one.
   */
  protected override async onAlarm(): Promise<void> {
    const now = Date.now();
    const at = await this.ownAlarmAt();
    if (at === null || at > now) return;
    await this.ctx.storage.put(NIGHTLY_KEY, now + NIGHTLY_RETRY_MS);
    const self = this.self;
    if (!self) throw new Error('nightly run not started: no op has named this desk');
    const night = nightDate(latestNight(now));
    const input = { deskId: self.id, night };
    const out = await this.runSystemOp(self, 'runs.nightly', input, 'nightly');
    if (!out.ok)
      throw new Error(`nightly run of desk ${self.id} not started: ${out.error.message}`);
    await this.ctx.storage.put(NIGHTLY_KEY, nextNight(now));
  }

  protected override async deliver(kind: string, payload: unknown): Promise<void> {
    if (kind === RUN_START)
      return deliverRunStart({ env: this.env, db: this.db, bus: this.bus }, payload as RunStart);
    if (kind === 'desk.indexed')
      return accountObject(this.env).indexDesk((payload as { deskId: string }).deskId);
    throw new Error(`unknown outbox message ${kind}`);
  }
}
