// Whether a repo's default branch is guarded by a person: Factory hands out tokens only for guarded repos.
// Answers are cached per repo for a minute, either way, so a busy lead does not ask GitHub on every token.

import { github, type Protection } from './api.ts';

const TTL_MS = 60_000;
const cache = new Map<string, { at: number; value: Protection }>();

export async function repoProtection(
  repo: { id: string; installationId: string; fullName: string },
  now = Date.now(),
): Promise<Protection> {
  const hit = cache.get(repo.id);
  if (hit && now - hit.at < TTL_MS) return hit.value;
  const value = await github().branchProtection(repo.installationId, repo.fullName);
  cache.set(repo.id, { at: now, value });
  return value;
}

/** For tests: forget every cached answer. */
export function clearProtectionCache(): void {
  cache.clear();
}

export function notProtectedMessage(fullName: string, reason: string): string {
  return `${fullName} is not protected: ${reason}. Add a ruleset on its default branch that requires at least one approving review, dismisses stale approvals (or requires approval of the last push), and that the Factory App cannot bypass.`;
}
