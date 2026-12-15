// A feed's poll as a Workflow (instance id: its feed_poll job's id): plan in the space object,
// read the feed through services/fetch, record the new items there. A step that fails for good
// ends the job failed and sets the feed's pollError.

import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from 'cloudflare:workers';
import type { FeedRequest } from '@nrvo/documents/service';
import type { Env } from '../env.ts';
import { fetchService } from '../fetchService.ts';
import { failure, inSpace, type Steps, serviceError } from './steps.ts';

export type FeedPollParams = { spaceId: string; jobId: string; sourceId: string };

const POLL: WorkflowStepConfig = {
  retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' },
  timeout: '2 minutes',
};

export async function feedPollSteps(
  env: Pick<Env, 'SPACE' | 'FETCH_URL' | 'FETCH_SECRET'>,
  p: FeedPollParams,
  step: Steps,
): Promise<string> {
  try {
    const req = await step.do('plan', () =>
      inSpace<FeedRequest | null>(env, p.spaceId, 'sources.jobPlan', {
        jobId: p.jobId,
        sourceId: p.sourceId,
      }),
    );
    if (!req) return 'nothing to poll';
    return await step.do('poll', POLL, async () => {
      let result: Awaited<ReturnType<ReturnType<typeof fetchService>['feed']>>;
      try {
        result = await fetchService(env).feed(req);
      } catch (e) {
        throw serviceError(e);
      }
      const out = await inSpace<{ summary: string }>(env, p.spaceId, 'sources.jobPolled', {
        jobId: p.jobId,
        sourceId: p.sourceId,
        result,
      });
      return out.summary;
    });
  } catch (e) {
    const message = failure(e);
    await step.do('fail', async () => {
      await inSpace(env, p.spaceId, 'documents.jobFailed', {
        jobId: p.jobId,
        sourceId: p.sourceId,
        message,
      });
    });
    return `failed: ${message}`.slice(0, 300);
  }
}

export class FeedPollFlow extends WorkflowEntrypoint<Env, FeedPollParams> {
  override run(event: Readonly<WorkflowEvent<FeedPollParams>>, step: WorkflowStep) {
    return feedPollSteps(this.env, event.payload, step);
  }
}
