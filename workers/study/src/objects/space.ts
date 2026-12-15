// Study's space object: one per space (ref `{ kind: 'space', id: spaceId }`, named
// `space:<spaceId>`), holding the space row, its jobs and its change log. The space ops run here
// (src/ops/spaces.ts, changes.ts, jobs.ts). What the account's index of spaces must reflect (the
// space was created, its name or settings changed) leaves through the outbox.

import { nextPollAt } from '@nrvo/documents/workers';
import { type OpOutcome, ScopedObjectBase } from '@nrvo/host';
import type { Actor, ObjectRef, Surface, TeamRole } from '@nrvo/kernel';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../../drizzle/space/migrations.js';
import type { JobStart } from '../documents.ts';
import type { Env } from '../env.ts';
import { flowInstanceId } from '../flows/steps.ts';
import {
  runWikiElsewhere,
  TEAM_INDEX_MESSAGE,
  type TeamIndexDelivery,
  WIKI_OBJECT_MESSAGE,
  type WikiObjectDelivery,
} from '../knowledge.ts';
import { nextJobTimeoutAt } from '../ops/jobs.ts';
import '../ops/index.ts';
import type { SpaceRecord } from '../schema/space.ts';
import { withCurrentObject } from './current.ts';
import { accountObject, teamObject } from './stubs.ts';

/** The outbox messages a space object sends (to the account's index). */
export const SPACE_MESSAGES = ['space.indexed', 'space.updated'] as const;

let teamDeliveryFault = false;

/** Tests only: every delivery to a team object fails while on (the team object is down). */
export function setTeamDeliveryFault(on: boolean): void {
  teamDeliveryFault = on;
}

/** The soonest a space's feed alarm fires again (a poll still running keeps its feed due). */
const FEED_ALARM_MIN_MS = 60_000;

type JobStarter = (m: JobStart) => Promise<void>;
let testStarter: JobStarter | null = null;

/** Tests only: start jobs with `f` instead of their Workflows (null: the Workflows again). */
export function setJobStartForTests(f: JobStarter | null): void {
  testStarter = f;
}

/**
 * Start a job's Workflow (the outbox's `job.start`). Its instance id is the job's, so a message
 * delivered twice (a crash after create) starts one Workflow: "already exists" is delivered.
 */
async function startJob(env: Env, m: JobStart): Promise<void> {
  if (testStarter) return testStarter(m);
  const id = flowInstanceId(m.jobId);
  try {
    if (m.kind === 'doc_fetch')
      await env.DOC_FETCH_FLOW.create({
        id,
        params: { spaceId: m.spaceId, jobId: m.jobId, documentId: m.documentId! },
      });
    else if (m.kind === 'feed_poll')
      await env.FEED_POLL_FLOW.create({
        id,
        params: { spaceId: m.spaceId, jobId: m.jobId, sourceId: m.sourceId! },
      });
    else throw new Error(`no Workflow runs ${m.kind} jobs`);
  } catch (e) {
    if (!alreadyExists(e)) throw e;
  }
}

const alreadyExists = (e: unknown) => /already.?exists/i.test(String((e as Error)?.message ?? e));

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

  /**
   * Internal wiki op `name` run here as the system (another wiki object of the team: wiki.move's
   * check, its outbox's moveIn / moveUndo). Answers the op's outcome.
   */
  wikiSystem(spaceId: string, name: string, input: object): Promise<OpOutcome> {
    const self: ObjectRef = { kind: 'space', id: spaceId };
    return withCurrentObject({ env: this.env, db: this.db, role: null, self }, () =>
      this.runSystemOp(self, name, input, 'wiki'),
    );
  }

  /**
   * When the feed alarm last ran (in memory). It starts at the object's start, so a new feed or a
   * restart polls a minute later, never in a burst.
   */
  #feedAlarmRanAt = Date.now();

  /**
   * The space's feeds poll themselves and its stuck jobs fail: the object's alarm (beside the
   * outbox's) is kept at the oldest unfinished job's timeout and at the next feed due, the latter
   * at least a minute after the feed alarm last ran, so a poll still running (its feed stays
   * due) never makes it spin. Runs after every op: the answer must not depend on the clock, or
   * each read would move the alarm.
   */
  protected override async ownAlarmAt(): Promise<number | null> {
    const feeds = await nextPollAt(this.db);
    const feedAt =
      feeds === null ? null : Math.max(feeds, this.#feedAlarmRanAt + FEED_ALARM_MIN_MS);
    const stuckAt = await nextJobTimeoutAt(this.db);
    if (feedAt === null) return stuckAt;
    return stuckAt === null ? feedAt : Math.min(feedAt, stuckAt);
  }

  /** Fail stuck jobs (jobs.reap), then start the polls of due feeds. */
  protected override async onAlarm(): Promise<void> {
    const self = this.self ?? spaceRefOfName((this.ctx.id as { name?: string }).name);
    const stuckAt = await nextJobTimeoutAt(this.db);
    if (stuckAt !== null && stuckAt <= Date.now())
      await this.jobStep('jobs.reap', { spaceId: self.id });
    const at = await nextPollAt(this.db);
    if (at === null || at > Date.now()) return;
    this.#feedAlarmRanAt = Date.now();
    await this.pollDueFeeds();
  }

  /** Start a poll of each due feed (sources.sweep); how many started. */
  async pollDueFeeds(): Promise<number> {
    const self = this.self ?? spaceRefOfName((this.ctx.id as { name?: string }).name);
    const out = (await this.jobStep('sources.sweep', { spaceId: self.id })) as { started: number };
    return out.started;
  }

  /**
   * `job.start` starts a Workflow; `wiki.team` goes to the team object's index (applyIndex is
   * idempotent); the space messages carry the space's record, which the account keeps in its
   * index.
   */
  protected override async deliver(kind: string, payload: unknown): Promise<void> {
    if (kind === 'job.start') return startJob(this.env, payload as JobStart);
    if (kind === WIKI_OBJECT_MESSAGE) {
      const { to, name, input } = payload as WikiObjectDelivery;
      await runWikiElsewhere(this.env, to, name, input);
      return;
    }
    if (kind === TEAM_INDEX_MESSAGE) {
      if (teamDeliveryFault) throw new Error('team object unavailable (test fault)');
      const { teamId, message } = payload as TeamIndexDelivery;
      return teamObject(this.env, teamId).applyIndex(teamId, message);
    }
    if (!(SPACE_MESSAGES as readonly string[]).includes(kind))
      throw new Error(`unknown outbox message ${kind}`);
    await accountObject(this.env).upsertSpaceIndex(payload as SpaceRecord);
  }
}
