// The scheduled sweep (every 15 minutes, cloudflare.config.ts): every started space polls its due
// feeds (SpaceObject.pollDueFeeds → sources.sweep), one step per space, so one space's failure
// neither stops nor repeats the others.

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { Env } from '../env.ts';
import { accountObject, spaceObject } from '../objects/stubs.ts';
import type { Steps } from './steps.ts';

export async function feedSweepSteps(
  env: Pick<Env, 'ACCOUNT' | 'SPACE'>,
  step: Steps,
): Promise<string> {
  const ids = await step.do('spaces', () => accountObject(env).spaceIds());
  let started = 0;
  for (const id of ids)
    started += await step.do(`sweep ${id}`, { retries: { limit: 2, delay: '5 seconds' } }, () =>
      spaceObject(env, id).pollDueFeeds(),
    );
  return `${started} polls started in ${ids.length} spaces`;
}

export class FeedSweepFlow extends WorkflowEntrypoint<Env, unknown> {
  override run(_event: Readonly<WorkflowEvent<unknown>>, step: WorkflowStep) {
    return feedSweepSteps(this.env, step);
  }
}
