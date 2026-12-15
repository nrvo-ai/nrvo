// The desk object: one per team (ref `{ kind: 'desk', id: teamId }`, named `desk:<teamId>`),
// holding the team's authored market data (exposures, labels, memberships, notes) and its change
// log. It starts on the first op that names it; there is no create. The desk ops run here
// (src/ops/authored.ts, changes.ts). The set also has the host's outbox, for what a desk will owe
// other objects and the analysis service after commit (an index of desks in use, run starts);
// nothing is enqueued yet, so `deliver` keeps the base's refusal.

import { type OpOutcome, ScopedObjectBase } from '@nrvo/host';
import type { Actor, ObjectRef, Surface, TeamRole } from '@nrvo/kernel';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../../drizzle/desk/migrations.js';
import type { Env } from '../env.ts';
import '../ops/index.ts';
import { withCurrentObject } from './current.ts';

export class DeskObject extends ScopedObjectBase<Env> {
  migrate(): Promise<void> {
    return migrate(this.db as never, migrations);
  }

  /** Desk ops run with this object's env, db, ref and the caller's role at hand. */
  override runOp(
    self: ObjectRef,
    name: string,
    input: unknown,
    actor: Actor,
    role: TeamRole,
    surface: Surface,
  ): Promise<OpOutcome> {
    return withCurrentObject({ env: this.env, db: this.db, role, self }, () =>
      super.runOp(self, name, input, actor, role, surface),
    );
  }
}
