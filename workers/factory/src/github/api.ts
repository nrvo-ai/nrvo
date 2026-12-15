// Every GitHub call Factory makes goes through GitHubApi, so tests and the webhook router can
// swap in the fake. Installation and user tokens live only inside one call: never stored, never
// logged, and never part of an error message (errors carry status codes, not response bodies).

import { appJwt } from '@nrvo/host';
import { badRequest, unavailable } from '@nrvo/kernel';
import { type Env, githubConfigured, type Settings, settings } from '../env.ts';

export interface PullSnapshot {
  number: number;
  state: 'open' | 'closed';
  draft: boolean;
  merged: boolean;
  mergeable: boolean | null;
  headSha: string;
  headRepoFullName: string;
  headRef: string;
  labels: string[];
}

export type Permissions = Record<string, 'read' | 'write'>;

export interface UserInstallation {
  id: string;
  accountLogin: string;
  accountType: 'User' | 'Organization';
}

/** What Factory asks of an installation token unless a caller narrows it. */
export const DEFAULT_PERMISSIONS: Permissions = {
  contents: 'write',
  pull_requests: 'write',
  issues: 'write',
  checks: 'read',
  metadata: 'read',
};

/** Whether a repo's default branch needs an approval of the last push that the Factory App cannot bypass. */
export type Protection =
  | { protected: true }
  /** unknown: GitHub erred or left out a field, so Factory could not tell (still refused). */
  | { protected: false; reason: string; unknown?: true };

export interface GitHubApi {
  installationToken(
    installationId: string,
    repoFullName: string,
    permissions: Permissions,
  ): Promise<{ token: string; expiresAt: string }>;
  getInstallation(
    installationId: string,
  ): Promise<{ id: string; accountLogin: string; accountType: 'User' | 'Organization' }>;
  listInstallationRepos(installationId: string): Promise<{ id: string; fullName: string }[]>;
  /** The App's installations the person behind `userToken` can reach (GitHub sign-in token). */
  listUserInstallations(userToken: string): Promise<UserInstallation[]>;
  createIssue(
    installationId: string,
    repoFullName: string,
    issue: { title: string; body: string },
  ): Promise<{ number: number; url: string }>;
  ensureLabel(installationId: string, repoFullName: string, name: string): Promise<void>;
  addLabels(
    installationId: string,
    repoFullName: string,
    number: number,
    labels: string[],
  ): Promise<void>;
  comment(
    installationId: string,
    repoFullName: string,
    number: number,
    body: string,
  ): Promise<{ url: string }>;
  getPull(installationId: string, repoFullName: string, number: number): Promise<PullSnapshot>;
  exchangeUserCode(code: string): Promise<string>;
  userAdministers(userToken: string, installationId: string): Promise<boolean>;
  /** Whether `login` belongs to the organization `org`, private membership included. */
  isOrgMember(installationId: string, org: string, login: string): Promise<boolean>;
  /** Reads the repo's rulesets on its default branch. Never throws for a GitHub error: that is unknown. */
  branchProtection(installationId: string, repoFullName: string): Promise<Protection>;
}

const NOT_SET_UP =
  'This server has no GitHub App configured (the operator sets GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET and GITHUB_APP_SLUG).';
const OAUTH_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const LIST_PAGE_LIMIT = 10;
/**
 * GitHub's API refuses a request without a User-Agent (403, "Request forbidden by administrative
 * rules"), and a Worker's fetch sends none of its own.
 */
export const USER_AGENT = 'nrvo-factory';

interface Result {
  status: number;
  ok: boolean;
  json: unknown;
}

export function createGitHubApi(
  cfg: Settings['github'],
  fetchImpl: typeof fetch = fetch,
): GitHubApi {
  function appKey(): string {
    if (!cfg.privateKey) {
      console.error('github app: no private key (GITHUB_APP_PRIVATE_KEY)');
      throw unavailable(
        'The GitHub App is not configured correctly on this server (see the server log).',
      );
    }
    return cfg.privateKey;
  }

  async function send(
    what: string,
    method: string,
    url: string,
    auth: string,
    body?: unknown,
    okStatuses: number[] = [],
  ): Promise<Result> {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: auth,
          'User-Agent': USER_AGENT,
          'X-GitHub-Api-Version': '2022-11-28',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      console.error(`github: ${what} failed (no response)`);
      throw unavailable(`GitHub could not be reached (${what}).`);
    }
    const json = await res.json().catch(() => null);
    if (!res.ok && !okStatuses.includes(res.status)) {
      console.error(`github: ${what} failed (${res.status})`);
      throw unavailable(`GitHub refused the request (${what}: status ${res.status}).`);
    }
    return { status: res.status, ok: res.ok, json };
  }

  const asApp = (what: string, method: string, path: string, body?: unknown) =>
    send(what, method, `${cfg.apiUrl}${path}`, `Bearer ${appJwt(cfg.appId!, appKey())}`, body);

  async function mint(
    installationId: string,
    repoFullName: string | null,
    permissions: Permissions,
  ): Promise<{ token: string; expiresAt: string }> {
    const body: Record<string, unknown> = { permissions };
    if (repoFullName) body.repositories = [repoFullName.split('/')[1]];
    const { json } = await asApp(
      `installation ${installationId} token`,
      'POST',
      `/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      body,
    );
    const t = json as { token?: string; expires_at?: string } | null;
    if (!t?.token) throw unavailable('GitHub returned no installation token.');
    return { token: t.token, expiresAt: t.expires_at ?? '' };
  }

  /** One call as the installation, on one repo: mint a token, use it, forget it. */
  async function asInstallation(
    what: string,
    installationId: string,
    repoFullName: string,
    method: string,
    path: string,
    body?: unknown,
    okStatuses: number[] = [],
  ): Promise<Result> {
    const { token } = await mint(installationId, repoFullName, DEFAULT_PERMISSIONS);
    return send(
      what,
      method,
      `${cfg.apiUrl}/repos/${repoFullName}${path}`,
      `Bearer ${token}`,
      body,
      okStatuses,
    );
  }

  const api: GitHubApi = {
    installationToken: (installationId, repoFullName, permissions) =>
      mint(installationId, repoFullName, permissions),

    async getInstallation(installationId) {
      const { json } = await asApp(
        `installation ${installationId} lookup`,
        'GET',
        `/app/installations/${encodeURIComponent(installationId)}`,
      );
      const i = json as { id?: number | string; account?: { login?: string; type?: string } };
      if (!i?.account?.login) throw unavailable('GitHub returned no account for the installation.');
      return {
        id: String(i.id ?? installationId),
        accountLogin: i.account.login,
        accountType: i.account.type === 'Organization' ? 'Organization' : 'User',
      };
    },

    async listInstallationRepos(installationId) {
      const { token } = await mint(installationId, null, { metadata: 'read' });
      const out: { id: string; fullName: string }[] = [];
      for (let page = 1; page <= LIST_PAGE_LIMIT; page++) {
        const { json } = await send(
          `installation ${installationId} repositories`,
          'GET',
          `${cfg.apiUrl}/installation/repositories?per_page=100&page=${page}`,
          `Bearer ${token}`,
        );
        const repos = (json as { repositories?: { id: number; full_name: string }[] })
          ?.repositories;
        for (const r of repos ?? []) out.push({ id: String(r.id), fullName: r.full_name });
        if ((repos?.length ?? 0) < 100) break;
      }
      return out;
    },

    async listUserInstallations(userToken) {
      const out: UserInstallation[] = [];
      for (let page = 1; page <= LIST_PAGE_LIMIT; page++) {
        const { json } = await send(
          'user installations',
          'GET',
          `${cfg.apiUrl}/user/installations?per_page=100&page=${page}`,
          `Bearer ${userToken}`,
        );
        const list = (
          json as {
            installations?: { id: number | string; account?: { login?: string; type?: string } }[];
          }
        )?.installations;
        for (const i of list ?? [])
          if (i.account?.login)
            out.push({
              id: String(i.id),
              accountLogin: i.account.login,
              accountType: i.account.type === 'Organization' ? 'Organization' : 'User',
            });
        if ((list?.length ?? 0) < 100) break;
      }
      return out;
    },

    async createIssue(installationId, repoFullName, issue) {
      const { json } = await asInstallation(
        `create issue in ${repoFullName}`,
        installationId,
        repoFullName,
        'POST',
        '/issues',
        issue,
      );
      const i = json as { number: number; html_url: string };
      return { number: i.number, url: i.html_url };
    },

    async ensureLabel(installationId, repoFullName, name) {
      // 422 means the label already exists.
      await asInstallation(
        `ensure label in ${repoFullName}`,
        installationId,
        repoFullName,
        'POST',
        '/labels',
        { name },
        [422],
      );
    },

    async addLabels(installationId, repoFullName, number, labels) {
      await asInstallation(
        `add labels in ${repoFullName}`,
        installationId,
        repoFullName,
        'POST',
        `/issues/${number}/labels`,
        { labels },
      );
    },

    async comment(installationId, repoFullName, number, body) {
      const { json } = await asInstallation(
        `comment in ${repoFullName}`,
        installationId,
        repoFullName,
        'POST',
        `/issues/${number}/comments`,
        { body },
      );
      return { url: (json as { html_url: string }).html_url };
    },

    async isOrgMember(installationId, org, login) {
      // A token for the organization only (Members: read), not for any repo. 204 is a member;
      // 404 is not one. Private members count: the App reads the org's members itself.
      const { token } = await mint(installationId, null, { members: 'read' });
      const { status } = await send(
        `membership of ${login} in ${org}`,
        'GET',
        `${cfg.apiUrl}/orgs/${encodeURIComponent(org)}/members/${encodeURIComponent(login)}`,
        `Bearer ${token}`,
        undefined,
        [404],
      );
      return status === 204;
    },

    async branchProtection(installationId, repoFullName) {
      let step = 'token';
      try {
        const { token } = await mint(installationId, repoFullName, { metadata: 'read' });
        const auth = `Bearer ${token}`;
        const repoUrl = `${cfg.apiUrl}/repos/${repoFullName}`;
        step = 'repository';
        const repo = await send(`read ${repoFullName}`, 'GET', repoUrl, auth);
        const branch = (repo.json as { default_branch?: string } | null)?.default_branch;
        if (!branch) throw new Error('no default branch');
        step = 'rules';
        const rules = await send(
          `read rules on ${branch} in ${repoFullName}`,
          'GET',
          `${repoUrl}/rules/branches/${encodeURIComponent(branch)}`,
          auth,
        );
        if (!Array.isArray(rules.json)) throw new Error('rules are not a list');
        // A candidate rule asks for at least one approval of the last push by someone other than
        // its pusher. Dismissing stale approvals alone isn't enough: the App could push, then
        // approve its own push (it isn't the PR's author on an adopted PR) and merge.
        const candidates = new Set<number>();
        let approvals = false;
        for (const r of rules.json as unknown[]) {
          const rule = r as {
            type?: string;
            ruleset_id?: number;
            parameters?: {
              required_approving_review_count?: number;
              require_last_push_approval?: boolean;
            };
          };
          if (
            rule.type !== 'pull_request' ||
            typeof rule.ruleset_id !== 'number' ||
            (rule.parameters?.required_approving_review_count ?? 0) < 1
          )
            continue;
          approvals = true;
          if (rule.parameters?.require_last_push_approval === true) candidates.add(rule.ruleset_id);
        }
        if (candidates.size === 0)
          return {
            protected: false,
            reason: approvals
              ? `no ruleset on ${branch} requires approval of the most recent push`
              : `no ruleset on ${branch} requires an approving review`,
          };
        step = 'rulesets';
        let unanswered = false;
        for (const id of candidates) {
          const rs = await send(
            `read ruleset ${id} in ${repoFullName}`,
            'GET',
            `${repoUrl}/rulesets/${id}?includes_parents=true`,
            auth,
          );
          const bypass = (rs.json as { current_user_can_bypass?: string } | null)
            ?.current_user_can_bypass;
          if (bypass === 'never') return { protected: true };
          if (typeof bypass !== 'string') unanswered = true;
        }
        if (unanswered) throw new Error('no current_user_can_bypass');
        return {
          protected: false,
          reason: `the Factory App can bypass every ruleset on ${branch} that requires an approving review`,
        };
      } catch {
        return { protected: false, unknown: true, reason: `GitHub: ${step}` };
      }
    },

    async getPull(installationId, repoFullName, number) {
      const { json } = await asInstallation(
        `read pull request in ${repoFullName}`,
        installationId,
        repoFullName,
        'GET',
        `/pulls/${number}`,
      );
      const p = json as {
        number: number;
        state: string;
        draft?: boolean;
        merged?: boolean;
        mergeable?: boolean | null;
        head: { sha: string; ref: string; repo?: { full_name: string } | null };
        labels?: { name: string }[];
      };
      return {
        number: p.number,
        state: p.state === 'open' ? 'open' : 'closed',
        draft: Boolean(p.draft),
        merged: Boolean(p.merged),
        mergeable: p.mergeable ?? null,
        headSha: p.head.sha,
        headRepoFullName: p.head.repo?.full_name ?? '',
        headRef: p.head.ref,
        labels: (p.labels ?? []).map((l) => l.name),
      };
    },

    async exchangeUserCode(code) {
      if (!cfg.clientId || !cfg.clientSecret) throw unavailable(NOT_SET_UP);
      let res: Response;
      try {
        res = await fetchImpl(OAUTH_TOKEN_URL, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': USER_AGENT,
          },
          body: JSON.stringify({
            client_id: cfg.clientId,
            client_secret: cfg.clientSecret,
            code,
          }),
        });
      } catch {
        console.error('github: code exchange failed (no response)');
        throw unavailable('GitHub could not be reached (code exchange).');
      }
      const json = (await res.json().catch(() => null)) as {
        access_token?: string;
        error?: string;
      } | null;
      if (!res.ok || !json?.access_token) {
        // GitHub answers 200 with an error field for a bad or used code.
        console.error(
          `github: code exchange failed (${res.status}${json?.error ? `, ${json.error}` : ''})`,
        );
        // A refused code is the caller's (bad_request); an outage or rate limit is ours to retry.
        if (json?.error || (res.status >= 400 && res.status < 500 && res.status !== 429))
          throw badRequest('GitHub did not accept the sign-in code.');
        throw unavailable('GitHub could not exchange the sign-in code.');
      }
      return json.access_token;
    },

    async userAdministers(userToken, installationId) {
      const inst = await api.getInstallation(installationId);
      const auth = `Bearer ${userToken}`;
      if (inst.accountType === 'User') {
        const r = await send(
          'user lookup',
          'GET',
          `${cfg.apiUrl}/user`,
          auth,
          undefined,
          [401, 403],
        );
        const login = (r.json as { login?: string } | null)?.login;
        return r.ok && login?.toLowerCase() === inst.accountLogin.toLowerCase();
      }
      const r = await send(
        'organization membership lookup',
        'GET',
        `${cfg.apiUrl}/user/memberships/orgs/${encodeURIComponent(inst.accountLogin)}`,
        auth,
        undefined,
        [401, 403, 404],
      );
      const m = r.json as { role?: string; state?: string } | null;
      return r.ok && m?.role === 'admin' && m?.state === 'active';
    },
  };
  return api;
}

// An injected API (tests): configuration only, no credentials or connections.
let injected: GitHubApi | null = null;

/** Inject an API (tests, or a server wired differently). */
export function useGitHub(api: GitHubApi): void {
  injected = api;
}

/** The GitHub API for the Worker env `env` (its settings); the injected one if any. */
export function github(env: Env): GitHubApi {
  if (injected) return injected;
  const s = settings(env);
  if (!githubConfigured(s)) throw unavailable(NOT_SET_UP);
  return createGitHubApi(s.github);
}
