// A pull request's delayed check as a Workflow: after a push GitHub works out mergeability
// later, so wait, then read the PR again in its team object (github.prCheck), retried while
// GitHub has no answer yet.

import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from 'cloudflare:workers';
import type { Env } from '../env.ts';
import { teamObject } from '../objects/stubs.ts';
import { type Steps, unwrap } from './github-event.ts';

export type PrCheckParams = { teamId: string; pullId: string };

/** Before the first read: GitHub needs a moment after a push (the old job's first retry). */
export const PR_CHECK_DELAY = '30 seconds';

const CHECK = {
  retries: { limit: 3, delay: '30 seconds', backoff: 'exponential' },
} as const satisfies WorkflowStepConfig;

export async function prCheckSteps(env: Env, p: PrCheckParams, step: Steps): Promise<string> {
  await step.sleep('wait', PR_CHECK_DELAY);
  return step.do(
    'check',
    CHECK,
    async () =>
      unwrap<{ summary: string }>(await teamObject(env, p.teamId).runPrCheck(p.teamId, p.pullId))
        .summary,
  );
}

export class PrCheckFlow extends WorkflowEntrypoint<Env, PrCheckParams> {
  override run(event: Readonly<WorkflowEvent<PrCheckParams>>, step: WorkflowStep) {
    return prCheckSteps(this.env, event.payload, step);
  }
}
