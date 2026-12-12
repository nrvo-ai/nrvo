// A GitHubApi for tests: records every call and returns deterministic values. Tests only.

import type { GitHubApi, PullSnapshot } from './api.ts';

export type FakeGitHub = GitHubApi & {
  calls: { method: string; args: unknown[] }[];
  pulls: Map<string, PullSnapshot>;
  /** "<userToken>:<installationId>" entries for which userAdministers is true. */
  admins: Set<string>;
  /** Installations getInstallation knows (default for an unseeded id: acme, an Organization). */
  installations: Map<string, { accountLogin: string; accountType: 'User' | 'Organization' }>;
  /** The repos listInstallationRepos returns per installation id (default: none). */
  installationRepos: Map<string, { id: string; fullName: string }[]>;
  /** What exchangeUserCode returns; null keeps `user-token-<code>`. */
  userToken: string | null;
};

export function fakeGitHub(): FakeGitHub {
  const calls: FakeGitHub['calls'] = [];
  const pulls = new Map<string, PullSnapshot>();
  const admins = new Set<string>();
  const installations: FakeGitHub['installations'] = new Map();
  const installationRepos: FakeGitHub['installationRepos'] = new Map();
  const issueCounters = new Map<string, number>();
  const rec = (method: string, args: unknown[]) => calls.push({ method, args });

  const fake: FakeGitHub = {
    calls,
    pulls,
    admins,
    installations,
    installationRepos,
    userToken: null,
    async installationToken(...args) {
      rec('installationToken', args);
      return { token: `fake-token-${args[0]}`, expiresAt: '2099-01-01T00:00:00Z' };
    },
    async getInstallation(installationId) {
      rec('getInstallation', [installationId]);
      const seeded = installations.get(installationId);
      return { id: installationId, accountLogin: 'acme', accountType: 'Organization', ...seeded };
    },
    async listInstallationRepos(installationId) {
      rec('listInstallationRepos', [installationId]);
      return installationRepos.get(installationId) ?? [];
    },
    async createIssue(installationId, repoFullName, issue) {
      rec('createIssue', [installationId, repoFullName, issue]);
      const n = (issueCounters.get(repoFullName) ?? 999) + 1;
      issueCounters.set(repoFullName, n);
      return { number: n, url: `https://github.com/${repoFullName}/issues/${n}` };
    },
    async ensureLabel(...args) {
      rec('ensureLabel', args);
    },
    async addLabels(...args) {
      rec('addLabels', args);
    },
    async comment(installationId, repoFullName, number, body) {
      rec('comment', [installationId, repoFullName, number, body]);
      return { url: `https://github.com/${repoFullName}/issues/${number}#issuecomment-1` };
    },
    async getPull(installationId, repoFullName, number) {
      rec('getPull', [installationId, repoFullName, number]);
      const p = pulls.get(`${repoFullName}#${number}`);
      if (!p) throw new Error(`fake github: no pull ${repoFullName}#${number}`);
      return p;
    },
    async exchangeUserCode(code) {
      rec('exchangeUserCode', [code]);
      return fake.userToken ?? `user-token-${code}`;
    },
    async userAdministers(userToken, installationId) {
      rec('userAdministers', [userToken, installationId]);
      return admins.has(`${userToken}:${installationId}`);
    },
  };
  return fake;
}
