// GitHub event processing as a Workflow: declared now so the Worker's config and exports are
// complete; Task 9 ports today's github_event job into it (PORTING.md).

import { WorkflowEntrypoint } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import type { Env } from '../env.ts';

export class GitHubEventFlow extends WorkflowEntrypoint<Env, { deliveryId: string }> {
  override async run(): Promise<void> {
    throw new NonRetryableError('GitHub events are not handled on the Worker yet.');
  }
}
