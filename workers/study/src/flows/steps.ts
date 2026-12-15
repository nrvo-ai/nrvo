// What the job Workflows share: the step interface (a fake one in tests), a call into the space
// object's internal ops, and the rule that ends a job when a step fails for good.

import type { WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import type { Env } from '../env.ts';
import { FetchServiceError } from '../fetchService.ts';
import { spaceObject } from '../objects/stubs.ts';

export type Steps = Pick<WorkflowStep, 'do' | 'sleep'>;

/** A job's Workflow instance id: its job id, with the dots Workflows refuse in an id as dashes. */
export const flowInstanceId = (jobId: string) => jobId.replaceAll('.', '-');

/**
 * Run internal op `name` in space `spaceId`'s object. A bad_request (invalid input, a refused
 * write) is a NonRetryableError: running it again cannot help.
 */
export async function inSpace<T>(
  env: Pick<Env, 'SPACE'>,
  spaceId: string,
  name: string,
  input: unknown,
): Promise<T> {
  try {
    return (await spaceObject(env, spaceId).jobStep(name, input)) as T;
  } catch (e) {
    const message = (e as Error)?.message ?? String(e);
    if (message.startsWith('bad_request:')) throw new NonRetryableError(message);
    throw e;
  }
}

/** A service refusal no retry can fix stops the step; anything else is retried. */
export function serviceError(e: unknown): Error {
  if (e instanceof FetchServiceError && e.permanent) return new NonRetryableError(e.message);
  return e instanceof Error ? e : new Error(String(e));
}

/** The message a failed step leaves on the job (Workflows may wrap the step's own error). */
export const failure = (e: unknown) =>
  ((e as Error)?.message ?? String(e)).replace(/^(NonRetryableError|Error):\s*/, '');
