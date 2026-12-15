// Study's space object: one per space (ref `{ kind: 'space', id: spaceId }`, named
// `space:<spaceId>`), holding the space row, its jobs and its change log. The space ops run here
// (src/ops/spaces.ts, changes.ts, jobs.ts). What the account's index of spaces must reflect (the
// space was created, its name or settings changed) leaves through the outbox.

import { type OpOutcome, ScopedObjectBase } from '@nrvo/host';
import type { Actor, ObjectRef, Surface, TeamRole } from '@nrvo/kernel';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../../drizzle/space/migrations.js';
import type { Env } from '../env.ts';
import '../ops/index.ts';
import type { SpaceRecord } from '../schema/space.ts';
import { withCurrentObject } from './current.ts';
import { accountObject } from './stubs.ts';

/** The outbox messages a space object sends (to the account's index). */
export const SPACE_MESSAGES = ['space.indexed', 'space.updated'] as const;

/** The space a space object's name (`space:<spaceId>`) names. */
function spaceRefOfName(name: string | undefined): ObjectRef {
  const id = name?.startsWith('space:') ? name.slice('space:'.length) : '';
  if (!id) throw new Error('This object is not a space object.');
  return { kind: 'space', id };
}

export class SpaceObject extends ScopedObjectBase<Env> {
  migrate(): Promise<void> {
    return migrate(this.db as never, migrations);
  }

  /** Space ops run with this object's env, db, ref and the caller's role at hand. */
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
   * Start this space (the space half of spaces.create, as `actor` with `role` in its team):
   * creates the space row and records its creation once; later calls return the same space.
   */
  init(
    space: {
      id: string;
      teamId: string;
      name: string;
      kind: 'topic' | 'course';
      code: string;
      description: string;
      topicMap: string[];
    },
    actor: Actor,
    role: TeamRole,
  ): Promise<OpOutcome> {
    return this.runOp(
      { kind: 'space', id: space.id },
      'spaces.init',
      space,
      actor,
      role,
      'internal',
    );
  }

  /**
   * One step of a job's Workflow: internal op `name` (documents.job*, sources.job*) run here as the
   * system. Answers the op's output; an op error is thrown (the step retries, or fails the job).
   */
  async jobStep(name: string, input: unknown): Promise<unknown> {
    const self = this.self ?? spaceRefOfName((this.ctx.id as { name?: string }).name);
    const out = await withCurrentObject({ env: this.env, db: this.db, role: null, self }, () =>
      this.runSystemOp(self, name, input, 'workflow'),
    );
    if (!out.ok) throw new Error(`${out.error.code}: ${out.error.message}`);
    return out.data;
  }

  /** Both messages carry the space's record: the account stores it in its index. */
  protected override async deliver(kind: string, payload: unknown): Promise<void> {
    if (kind === 'job.start') throw new Error('no flows yet');
    if (!(SPACE_MESSAGES as readonly string[]).includes(kind))
      throw new Error(`unknown outbox message ${kind}`);
    await accountObject(this.env).upsertSpaceIndex(payload as SpaceRecord);
  }
}
