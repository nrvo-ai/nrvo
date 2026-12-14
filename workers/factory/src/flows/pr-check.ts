// A pull request's delayed check as a Workflow: declared now so the Worker's config and exports
// are complete; Task 9 ports today's pr_check job into it (PORTING.md).

import { WorkflowEntrypoint } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import type { Env } from '../env.ts';

export class PrCheckFlow extends WorkflowEntrypoint<Env, { teamId: string; pullId: string }> {
  override async run(): Promise<void> {
    throw new NonRetryableError('Pull request checks do not run on the Worker yet.');
  }
}
