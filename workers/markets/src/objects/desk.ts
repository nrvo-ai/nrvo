// The desk object: one per team (ref `{ kind: 'desk', id: teamId }`, named `desk:<teamId>`),
// holding the team's authored market data (exposures, labels, memberships, notes), its change
// log and its analysis runs. It starts on the first op that names it; there is no create. The
// desk ops run here (src/ops/). Its outbox carries what it owes after commit: `desk.indexed`
// (once, on its first op: the account object's index of desks, which the nightly cron reads) and
// `run.start` (a run to send to the analysis service, src/ops/runs.ts).

import { enqueue, type OpOutcome, objectName, ScopedObjectBase } from '@nrvo/host';
import type { Actor, ObjectRef, Surface, TeamRole } from '@nrvo/kernel';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../../drizzle/desk/migrations.js';
import type { Env } from '../env.ts';
import '../ops/index.ts';
import { deliverRunStart, RUN_START } from '../ops/runs.ts';
import { withCurrentObject } from './current.ts';
import { accountObject } from './stubs.ts';

/** The storage key set once the desk has reported itself to the account's index. */
const INDEXED_KEY = 'markets:indexed';

/** How long before the alarm delivers a report an op left behind (the base's guard). */
const REPORT_GUARD_MS = 30_000;

export class DeskObject extends ScopedObjectBase<Env> {
  /** Whether this desk is known to have reported itself (in memory; the truth is storage). */
  #indexed = false;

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
    await this.#reportOnce(self);
    return withCurrentObject({ env: this.env, db: this.db, role, self }, () =>
      super.runOp(self, name, input, actor, role, surface),
    );
  }

  /** Internal ops run as the system the same way, with no role (the nightly runs.start). */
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
   * before the flag) is harmless: the index is idempotent.
   */
  async #reportOnce(self: ObjectRef): Promise<void> {
    if (this.#indexed) return;
    const named = (this.ctx.id as { name?: string }).name;
    // A ref this object would refuse (the base answers not_found) is never reported.
    if (self.kind !== 'desk' || (named !== undefined && named !== objectName(self))) return;
    if (!(await this.ctx.storage.get<boolean>(INDEXED_KEY))) {
      await enqueue(this.db, { kind: 'desk.indexed', payload: { deskId: self.id } });
      await this.ctx.storage.put(INDEXED_KEY, true);
      if ((await this.ctx.storage.getAlarm()) === null)
        await this.ctx.storage.setAlarm(Date.now() + REPORT_GUARD_MS);
    }
    this.#indexed = true;
  }

  protected override async deliver(kind: string, payload: unknown): Promise<void> {
    if (kind === RUN_START)
      return deliverRunStart(
        { env: this.env, db: this.db, bus: this.bus },
        payload as { runRowId: string },
      );
    if (kind === 'desk.indexed')
      return accountObject(this.env).indexDesk((payload as { deskId: string }).deskId);
    throw new Error(`unknown outbox message ${kind}`);
  }
}
