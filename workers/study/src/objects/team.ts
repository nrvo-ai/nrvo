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

/** The team a team object's name (`team:<teamId>`) names. */
function teamRefOfName(name: string | undefined): ObjectRef {
  const id = name?.startsWith('team:') ? name.slice('team:'.length) : '';
  if (!id) throw new Error('This object is not a team object.');
  return { kind: 'team', id };
}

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

  #ref(): ObjectRef {
    return this.self ?? teamRefOfName((this.ctx.id as { name?: string }).name);
  }

  /** Internal op `name` run here as the system; answers its output, throws its error. */
  async #system(name: string, input: unknown, client: string): Promise<unknown> {
    const self = this.#ref();
    const out = await withCurrentObject({ env: this.env, db: this.db, role: null, self }, () =>
      this.runSystemOp(self, name, input, client),
    );
    if (!out.ok) throw new Error(`${out.error.code}: ${out.error.message}`);
    return out.data;
  }

  /** A space object's index message (its outbox delivers it here). Idempotent. */
  async applyIndex(message: IndexMessage): Promise<void> {
    await this.#system('wiki.applyIndex', { teamId: this.#ref().id, message }, 'outbox');
  }

  /** What a space op needs of its team (called from the op's `prepare`). */
  wikiView(q: TeamViewQuery): Promise<TeamView> {
    return this.#system(
      'wiki.teamView',
      { teamId: this.#ref().id, query: q },
      'space',
    ) as Promise<TeamView>;
  }
}
