// One GitHub webhook delivery as a Workflow (instance id = the delivery id; the payload stays in
// the account object). Steps: find the installation's team; if no team has claimed it yet, wait
// up to 7 days for the claim (the claim wakes the instance); apply the delivery in the team object
// (github.event, once per delivery, retried); start a PrCheckFlow for each pull it asks to
// check; forget the stored payload. A step that finished is never run again when the instance
// resumes after a failure.

import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import type { OpOutcome } from '@nrvo/host';
import type { Env } from '../env.ts';
import type { InstallationChange } from '../objects/account.ts';
import { accountObject, teamObject } from '../objects/stubs.ts';

/** What GitHubEventFlow takes: the delivery to apply. */
export type GitHubEventParams = { deliveryId: string };

/** The event the install claim sends a waiting instance (github/setup.ts). */
export const CLAIMED_EVENT = 'installation-claimed';
export type ClaimedPayload = { teamId: string };

/** How long an event of an unclaimed installation waits for its claim before it is dropped. */
export const CLAIM_TIMEOUT = '7 days';

const APPLY = {
  retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' },
} as const satisfies WorkflowStepConfig;

/** The steps a flow uses (a real WorkflowStep, or an inline one in tests). */
export type Steps = Pick<WorkflowStep, 'do' | 'waitForEvent' | 'sleep'>;

/**
 * An object's op outcome as a step's result. A permanent failure (`bad_request`: PermanentError,
 * invalid input) is a NonRetryableError, so the step is not retried; anything else is retried.
 */
export function unwrap<T>(o: OpOutcome): T {
  if (o.ok) return o.data as T;
  if (o.error.code === 'bad_request') throw new NonRetryableError(o.error.message);
  throw new Error(`${o.error.code}: ${o.error.message}`);
}

export const alreadyExists = (e: unknown) =>
  /already.?exists/i.test(String((e as Error)?.message ?? e));

const isInstallationEvent = (event: string) =>
  event === 'installation' || event === 'installation_repositories';

/** The flow's steps for delivery `deliveryId` (instance `instanceId`); returns a summary. */
export async function githubEventSteps(
  env: Env,
  deliveryId: string,
  instanceId: string,
  step: Steps,
): Promise<string> {
  const account = accountObject(env);
  const forget = () => step.do('forget', () => account.forgetDelivery(deliveryId));

  const found = await step.do('team', async () => {
    const info = await account.deliveryInfo(deliveryId);
    if (!info) throw new NonRetryableError(`Delivery ${deliveryId} is not stored.`);
    const { event, installationId } = info;
    const teamId = installationId ? await account.teamOfInstallation(installationId) : null;
    return { event, installationId, teamId };
  });
  const { installationId } = found;
  if (!installationId) {
    await forget();
    return `skipped: ${found.event} names no installation`;
  }

  let teamId = found.teamId;
  let change: InstallationChange | null = null;
  if (isInstallationEvent(found.event)) {
    // The account's row first; an unclaimed installation's repos come with its claim.
    change = await step.do('installation', async (): Promise<InstallationChange | null> => {
      const c = await account.applyInstallationEvent(deliveryId);
      return (
        c && {
          installationId: c.installationId,
          teamId: c.teamId,
          before: c.before,
          after: c.after,
        }
      );
    });
    teamId = change?.teamId ?? null;
    if (!teamId) {
      await forget();
      return `${found.event}: installation ${installationId} recorded`;
    }
  } else if (!teamId) {
    teamId = await step.do(
      'await claim',
      async (): Promise<string | null> => account.awaitClaim(installationId, instanceId),
    );
    if (!teamId) {
      try {
        const claimed = await step.waitForEvent<ClaimedPayload>('claimed', {
          type: CLAIMED_EVENT,
          timeout: CLAIM_TIMEOUT,
        });
        teamId = claimed.payload.teamId;
      } catch {
        // Never claimed: the event is dropped, as an unclaimed installation's events always were.
        await forget();
        return 'skipped: unclaimed installation';
      }
    }
  }

  const team = teamId;
  const result = await step.do('apply', APPLY, async () =>
    unwrap<{ summary: string; pullChecks: string[] }>(
      await teamObject(env, team).applyGitHubEvent(team, deliveryId, installationId, change),
    ),
  );
  if (result.pullChecks.length)
    await step.do('schedule check', async () => {
      // Ids from the delivery: a retried step starts no check twice.
      for (const [i, pullId] of result.pullChecks.entries())
        try {
          await env.PR_CHECK_FLOW.create({
            id: `${deliveryId}-check-${i}`,
            params: { teamId: team, pullId },
          });
        } catch (e) {
          if (!alreadyExists(e)) throw e;
        }
      return result.pullChecks.length;
    });
  await forget();
  return result.summary;
}

export class GitHubEventFlow extends WorkflowEntrypoint<Env, GitHubEventParams> {
  override run(event: Readonly<WorkflowEvent<GitHubEventParams>>, step: WorkflowStep) {
    return githubEventSteps(this.env, event.payload.deliveryId, event.instanceId, step);
  }
}
