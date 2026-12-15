// Whether a repo's default branch is guarded by a person: Factory hands out tokens only for guarded repos.
// Answers are cached per repo for a minute, either way, so a busy lead does not ask GitHub on every token;
// an unknown answer (GitHub erred) only for 10 seconds, so a blip clears quickly. The cache lives in the
// isolate's memory: another isolate may ask GitHub again, which only costs a call.

import type { Env } from '../env.ts';
import { github, type Protection } from './api.ts';

const TTL_MS = 60_000;
const UNKNOWN_TTL_MS = 10_000;
const cache = new Map<string, { at: number; value: Protection }>();

export async function repoProtection(
  env: Env,
  repo: { id: string; installationId: string; fullName: string },
  now = Date.now(),
): Promise<Protection> {
  const hit = cache.get(repo.id);
  if (hit) {
    const ttl = !hit.value.protected && hit.value.unknown ? UNKNOWN_TTL_MS : TTL_MS;
    if (now - hit.at < ttl) return hit.value;
  }
  const value = await github(env).branchProtection(repo.installationId, repo.fullName);
  cache.set(repo.id, { at: now, value });
  return value;
}

/** For tests: forget every cached answer. */
export function clearProtectionCache(): void {
  cache.clear();
}

/** The forbidden message for a repo whose protection could not be confirmed; reason is `GitHub: <step>`. */
export function couldNotConfirmMessage(fullName: string, reason: string): string {
  return `Factory could not confirm ${fullName} is protected (${reason}); try again in a minute.`;
}

export function notProtectedMessage(fullName: string, reason: string): string {
  return `${fullName} is not protected: ${reason}. Add a ruleset on its default branch that requires at least one approving review and approval of the most recent push, and that the Factory App cannot bypass.`;
}
