// One GitHub webhook delivery as a Workflow (instance id = the delivery id; the payload stays in
// the account object). Steps: find the installation's team; if no team has claimed it yet, wait
// up to 7 days from the delivery for the claim (the claim wakes the instance; the claim is also
// looked up again every hour, in case the wake-up was lost); apply the delivery in the team object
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

/** How long after its delivery an event of an unclaimed installation may wait for its claim. */
export const CLAIM_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * The longest single wait for the claim's event: after each, the claim is looked up again, so a
 * wake-up that never arrives (a failed sendEvent, a crash after the claim) costs at most this.
 */
export const CLAIM_POLL_MS = 60 * 60 * 1000;

/**
 * Whether `e` is a `waitForEvent` that ran out of time. Each runtime throws its own shape:
 * - open-compute: `new Error('WORKFLOW_EVENT_TIMEOUT')` (name `Error`; open-compute's
 *   packages/runtime/src/workflows/runner.ts, the failed-reply branch, via `workflowError` in
 *   workflows/codec.ts);
 * - Cloudflare and the vitest pool (miniflare): a `WorkflowTimeoutError`, "Execution timed out
 *   after <n>ms".
 * Any other error is not a timeout.
 */
export function isWaitTimeout(e: unknown): boolean {
  const { name, message } = (e ?? {}) as { name?: unknown; message?: unknown };
  return (
    message === 'WORKFLOW_EVENT_TIMEOUT' ||
    name === 'WorkflowTimeoutError' ||
    /timed out/i.test(String(message ?? ''))
  );
}

/**
 * Wait for installation `installationId` to be claimed; its team, or null when the delivery
 * (received at `receivedAt`, ms) waited CLAIM_TIMEOUT_MS in all. Waits at most CLAIM_POLL_MS for
 * the claim's event at a time, then asks the account object again. The clock is read only inside
 * steps, and step names number the rounds, so a replay takes the same path.
 */
async function awaitClaim(
  account: ReturnType<typeof accountObject>,
  step: Steps,
  installationId: string,
  instanceId: string,
  receivedAt: number,
  clock: () => number,
): Promise<string | null> {
  const deadline = receivedAt + CLAIM_TIMEOUT_MS;
  let seen = await step.do(
    'await claim',
    async (): Promise<{ teamId: string | null; now: number }> => ({
      teamId: await account.awaitClaim(installationId, instanceId),
      now: clock(),
    }),
  );
  for (let round = 1; !seen.teamId; round++) {
    const left = deadline - seen.now;
    if (left <= 0) {
      await step.do('give up', () => account.dropClaimWaiter(installationId, instanceId));
      return null;
    }
    try {
      const claimed = await step.waitForEvent<ClaimedPayload>(`claimed ${round}`, {
        type: CLAIMED_EVENT,
        timeout: Math.min(CLAIM_POLL_MS, left),
      });
      return claimed.payload.teamId;
    } catch (e) {
      if (!isWaitTimeout(e)) throw e;
    }
    seen = await step.do(
      `claim check ${round}`,
      async (): Promise<{ teamId: string | null; now: number }> => ({
        teamId: await account.teamOfInstallation(installationId),
        now: clock(),
      }),
    );
  }
  return seen.teamId;
}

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
  clock: () => number = Date.now,
): Promise<string> {
  const account = accountObject(env);
  const forget = () => step.do('forget', () => account.forgetDelivery(deliveryId));

  const found = await step.do('team', async () => {
    const info = await account.deliveryInfo(deliveryId);
    if (!info) throw new NonRetryableError(`Delivery ${deliveryId} is not stored.`);
    const { event, installationId, receivedAt } = info;
    const teamId = installationId ? await account.teamOfInstallation(installationId) : null;
    return { event, installationId, receivedAt, teamId };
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
    teamId = await awaitClaim(account, step, installationId, instanceId, found.receivedAt, clock);
    if (!teamId) {
      // Never claimed: the event is dropped, as an unclaimed installation's events always were.
      await forget();
      return 'skipped: unclaimed installation';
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
