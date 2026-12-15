// Study's team object: one per team (ref `{ kind: 'team', id: teamId }`, named `team:<teamId>`),
// holding the team's shared wiki, its change log and the team index (a derived copy of every
// space page's names and links, fed by the space objects' outboxes). Team-wiki ops run here; the
// space objects reach it through applyIndex (their outbox) and wikiView (an op's `prepare`).

import { type OpOutcome, ScopedObjectBase } from '@nrvo/host';
import type { Actor, ObjectRef, Surface, TeamRole } from '@nrvo/kernel';
import type { IndexMessage, TeamView, TeamViewQuery } from '@nrvo/knowledge/workers';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../../drizzle/team/migrations.js';
import type { Env } from '../env.ts';
import '../ops/index.ts';
import { withCurrentObject } from './current.ts';

export class TeamObject extends ScopedObjectBase<Env> {
  migrate(): Promise<void> {
    return migrate(this.db as never, migrations);
  }

  /** Team ops run with this object's env, db, ref and the caller's role at hand. */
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

  /**
   * Internal op `name` run here as the system; answers its output, throws its error. Callers
   * name the team (an object reached by RPC first does not know its own name).
   */
  async #system(teamId: string, name: string, input: unknown, client: string): Promise<unknown> {
    const self: ObjectRef = { kind: 'team', id: teamId };
    const out = await withCurrentObject({ env: this.env, db: this.db, role: null, self }, () =>
      this.runSystemOp(self, name, input, client),
    );
    if (!out.ok) throw new Error(`${out.error.code}: ${out.error.message}`);
    return out.data;
  }

  /** A space object's index message for team `teamId` (its outbox delivers it). Idempotent. */
  async applyIndex(teamId: string, message: IndexMessage): Promise<void> {
    await this.#system(teamId, 'wiki.applyIndex', { teamId, message }, 'outbox');
  }

  /** What a space op needs of team `teamId` (called from the op's `prepare`). */
  wikiView(teamId: string, q: TeamViewQuery): Promise<TeamView> {
    return this.#system(
      teamId,
      'wiki.teamView',
      { teamId, query: q },
      'space',
    ) as Promise<TeamView>;
  }
}
