import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createGitHubApi, DEFAULT_PERMISSIONS, USER_AGENT } from './api.ts';

// The App's private key is a secret binding holding the PEM text.
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
}) as string;

const cfg = {
  appId: '123',
  privateKey,
  webhookSecret: 's',
  clientId: 'cid',
  clientSecret: 'csecret',
  apiUrl: 'https://gh.test',
  appSlug: 'factory',
};

type Req = { url: string; method: string; headers: Record<string, string>; body: unknown };

/** Routes "METHOD url" to a canned [status, json]; records every request. */
function stub(routes: Record<string, [number, unknown]>) {
  const reqs: Req[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    reqs.push({
      url,
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    const hit = routes[`${init.method ?? 'GET'} ${url}`];
    if (!hit) return new Response('{}', { status: 599 });
    return new Response(JSON.stringify(hit[1]), { status: hit[0] });
  }) as unknown as typeof fetch;
  return { reqs, fetchImpl };
}

describe('GitHub API client', () => {
  it('installationToken asks for one repo and the given permissions', async () => {
    const { reqs, fetchImpl } = stub({
      'POST https://gh.test/app/installations/42/access_tokens': [
        201,
        { token: 'ghs_x', expires_at: '2030-01-01T00:00:00Z' },
      ],
    });
    const api = createGitHubApi(cfg, fetchImpl);
    const t = await api.installationToken('42', 'acme/web', DEFAULT_PERMISSIONS);
    expect(t).toEqual({ token: 'ghs_x', expiresAt: '2030-01-01T00:00:00Z' });
    expect(reqs[0]!.body).toEqual({ repositories: ['web'], permissions: DEFAULT_PERMISSIONS });
    expect(reqs[0]!.headers.Authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(reqs[0]!.headers.Accept).toBe('application/vnd.github+json');
    expect(reqs[0]!.headers['X-GitHub-Api-Version']).toBe('2022-11-28');
    // GitHub refuses a request without one, and a Worker's fetch adds none.
    expect(reqs[0]!.headers['User-Agent']).toBe(USER_AGENT);
  });

  it('listUserInstallations pages /user/installations with the user token', async () => {
    const inst = (i: number) => ({ id: i, account: { login: `acme${i}`, type: 'Organization' } });
    const { reqs, fetchImpl } = stub({
      'GET https://gh.test/user/installations?per_page=100&page=1': [
        200,
        { installations: Array.from({ length: 100 }, (_, i) => inst(i + 1)) },
      ],
      'GET https://gh.test/user/installations?per_page=100&page=2': [
        200,
        { installations: [{ id: 101, account: { login: 'me', type: 'User' } }] },
      ],
    });
    const out = await createGitHubApi(cfg, fetchImpl).listUserInstallations('utok');
    expect(out).toHaveLength(101);
    expect(out[0]).toEqual({ id: '1', accountLogin: 'acme1', accountType: 'Organization' });
    expect(out[100]).toEqual({ id: '101', accountLogin: 'me', accountType: 'User' });
    expect(reqs.map((r) => r.url.slice(-6))).toEqual(['page=1', 'page=2']);
    for (const r of reqs) {
      expect(r.headers.Authorization).toBe('Bearer utok');
      expect(r.headers['User-Agent']).toBe(USER_AGENT);
    }
  });

  it('createIssue mints a repo-scoped token and uses it', async () => {
    const { reqs, fetchImpl } = stub({
      'POST https://gh.test/app/installations/42/access_tokens': [201, { token: 'ghs_x' }],
      'POST https://gh.test/repos/acme/web/issues': [201, { number: 7, html_url: 'u' }],
    });
    const out = await createGitHubApi(cfg, fetchImpl).createIssue('42', 'acme/web', {
      title: 't',
      body: 'b',
    });
    expect(out).toEqual({ number: 7, url: 'u' });
    expect(reqs[1]!.headers.Authorization).toBe('Bearer ghs_x');
  });

  it('userAdministers: org admin yes, org member no, user install by login', async () => {
    const inst = (login: string, type: string) =>
      [200, { id: 1, account: { login, type } }] as [number, unknown];
    const org = stub({
      'GET https://gh.test/app/installations/1': inst('acme', 'Organization'),
      'GET https://gh.test/user/memberships/orgs/acme': [200, { role: 'admin', state: 'active' }],
    });
    expect(await createGitHubApi(cfg, org.fetchImpl).userAdministers('utok', '1')).toBe(true);
    expect(org.reqs[1]!.headers.Authorization).toBe('Bearer utok');

    const member = stub({
      'GET https://gh.test/app/installations/1': inst('acme', 'Organization'),
      'GET https://gh.test/user/memberships/orgs/acme': [200, { role: 'member', state: 'active' }],
    });
    expect(await createGitHubApi(cfg, member.fetchImpl).userAdministers('utok', '1')).toBe(false);

    const pending = stub({
      'GET https://gh.test/app/installations/1': inst('acme', 'Organization'),
      'GET https://gh.test/user/memberships/orgs/acme': [200, { role: 'admin', state: 'pending' }],
    });
    expect(await createGitHubApi(cfg, pending.fetchImpl).userAdministers('utok', '1')).toBe(false);

    const outsider = stub({
      'GET https://gh.test/app/installations/1': inst('acme', 'Organization'),
      'GET https://gh.test/user/memberships/orgs/acme': [404, { message: 'Not Found' }],
    });
    expect(await createGitHubApi(cfg, outsider.fetchImpl).userAdministers('utok', '1')).toBe(false);

    const self = stub({
      'GET https://gh.test/app/installations/1': inst('Alice', 'User'),
      'GET https://gh.test/user': [200, { login: 'alice' }],
    });
    expect(await createGitHubApi(cfg, self.fetchImpl).userAdministers('utok', '1')).toBe(true);

    const other = stub({
      'GET https://gh.test/app/installations/1': inst('alice', 'User'),
      'GET https://gh.test/user': [200, { login: 'mallory' }],
    });
    expect(await createGitHubApi(cfg, other.fetchImpl).userAdministers('utok', '1')).toBe(false);
  });

  it('isOrgMember: an org-only Members token, 204 is a member, 404 is not', async () => {
    const reqs: Req[] = [];
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      reqs.push({
        url,
        method: init.method ?? 'GET',
        headers: init.headers as Record<string, string>,
        body: init.body ? JSON.parse(init.body as string) : undefined,
      });
      if (url.endsWith('/access_tokens'))
        return new Response(JSON.stringify({ token: 'ghs_m', expires_at: 'x' }), { status: 201 });
      if (url === 'https://gh.test/orgs/acme/members/alice')
        return new Response(null, { status: 204 });
      if (url === 'https://gh.test/orgs/acme/members/bob')
        return new Response('{"message":"Not Found"}', { status: 404 });
      return new Response('{}', { status: 599 });
    }) as unknown as typeof fetch;
    const api = createGitHubApi(cfg, fetchImpl);
    expect(await api.isOrgMember('42', 'acme', 'alice')).toBe(true);
    expect(await api.isOrgMember('42', 'acme', 'bob')).toBe(false);
    // The token covers no repository and can only read members.
    expect(reqs[0]!.body).toEqual({ permissions: { members: 'read' } });
    expect(reqs[1]!.headers.Authorization).toBe('Bearer ghs_m');
    await expect(api.isOrgMember('42', 'acme', 'carol')).rejects.toThrow(/membership of carol/);
  });

  it('a GitHub error becomes unavailable without echoing the token', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { fetchImpl } = stub({
      'POST https://gh.test/app/installations/42/access_tokens': [201, { token: 'ghs_secret' }],
      'POST https://gh.test/repos/acme/web/issues': [403, { message: 'bad ghs_secret' }],
    });
    const err = await createGitHubApi(cfg, fetchImpl)
      .createIssue('42', 'acme/web', { title: 't', body: 'b' })
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('403');
    expect((err as Error).message).not.toContain('ghs_secret');
    expect(log.mock.calls.flat().join(' ')).not.toContain('ghs_secret');
    log.mockRestore();
  });

  it('exchangeUserCode posts the client credentials and returns the token', async () => {
    const { reqs, fetchImpl } = stub({
      'POST https://github.com/login/oauth/access_token': [200, { access_token: 'gho_u' }],
    });
    expect(await createGitHubApi(cfg, fetchImpl).exchangeUserCode('code1')).toBe('gho_u');
    expect(reqs[0]!.body).toEqual({ client_id: 'cid', client_secret: 'csecret', code: 'code1' });
  });

  it('getPull maps the GitHub shape', async () => {
    const { fetchImpl } = stub({
      'POST https://gh.test/app/installations/42/access_tokens': [201, { token: 'ghs_x' }],
      'GET https://gh.test/repos/acme/web/pulls/5': [
        200,
        {
          number: 5,
          state: 'open',
          draft: false,
          merged: false,
          mergeable: null,
          head: { sha: 'abc', ref: 'feat', repo: { full_name: 'fork/web' } },
          labels: [{ name: 'lead:x' }],
        },
      ],
    });
    expect(await createGitHubApi(cfg, fetchImpl).getPull('42', 'acme/web', 5)).toEqual({
      number: 5,
      state: 'open',
      draft: false,
      merged: false,
      mergeable: null,
      headSha: 'abc',
      headRepoFullName: 'fork/web',
      headRef: 'feat',
      labels: ['lead:x'],
    });
  });

  describe('branchProtection', () => {
    const pr = (
      id: number,
      count = 1,
      fresh: { dismiss_stale_reviews_on_push?: boolean; require_last_push_approval?: boolean } = {
        require_last_push_approval: true,
      },
    ) => ({
      type: 'pull_request',
      ruleset_id: id,
      ruleset_source_type: 'Organization',
      parameters: { required_approving_review_count: count, ...fresh },
    });
    function protectionApi(
      rules: unknown[],
      rulesets: Record<number, { status: number; bypass?: string }>,
    ) {
      const reqs: Req[] = [];
      const fetchImpl = (async (url: string, init: RequestInit = {}) => {
        reqs.push({
          url,
          method: init.method ?? 'GET',
          headers: init.headers as Record<string, string>,
          body: init.body ? JSON.parse(init.body as string) : undefined,
        });
        const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
        if (url.endsWith('/access_tokens')) return json({ token: 'ghs_p' }, 201);
        if (url === 'https://gh.test/repos/acme/web') return json({ default_branch: 'trunk' });
        if (url === 'https://gh.test/repos/acme/web/rules/branches/trunk') return json(rules);
        const m = url.match(/\/repos\/acme\/web\/rulesets\/(\d+)\?includes_parents=true$/);
        const rs = m ? rulesets[Number(m[1])] : undefined;
        if (rs) {
          return json(
            rs.status === 200 ? { id: Number(m![1]), current_user_can_bypass: rs.bypass } : {},
            rs.status,
          );
        }
        return json({}, 599);
      }) as unknown as typeof fetch;
      return { reqs, api: createGitHubApi(cfg, fetchImpl) };
    }

    it('branchProtection: an approval rule the App cannot bypass is protected', async () => {
      const { reqs, api } = protectionApi([pr(7), { type: 'deletion', ruleset_id: 7 }], {
        7: { status: 200, bypass: 'never' },
      });
      expect(await api.branchProtection('42', 'acme/web')).toEqual({ protected: true });
      expect(reqs[0]!.body).toEqual({ repositories: ['web'], permissions: { metadata: 'read' } });
      for (const r of reqs.slice(1)) expect(r.headers.Authorization).toBe('Bearer ghs_p');
    });

    it('branchProtection: 0 approvals, or no pull_request rule, is unprotected', async () => {
      const reason = 'no ruleset on trunk requires an approving review';
      for (const rules of [[pr(7, 0)], [{ type: 'deletion', ruleset_id: 7 }], []]) {
        const { api } = protectionApi(rules, { 7: { status: 200, bypass: 'never' } });
        expect(await api.branchProtection('42', 'acme/web')).toEqual({
          protected: false,
          reason,
        });
      }
    });

    it('branchProtection: the last push must be approved (dismissing stale approvals is not enough)', async () => {
      const stale = {
        dismiss_stale_reviews_on_push: false,
        require_last_push_approval: false,
      };
      const dismissOnly = {
        dismiss_stale_reviews_on_push: true,
        require_last_push_approval: false,
      };
      for (const rules of [
        [pr(7, 1, stale)],
        [pr(7, 1, {})],
        [pr(7, 1, dismissOnly)],
        [pr(7, 2, stale), pr(8, 0)],
      ]) {
        const { api } = protectionApi(rules, {
          7: { status: 200, bypass: 'never' },
          8: { status: 200, bypass: 'never' },
        });
        expect(await api.branchProtection('42', 'acme/web')).toEqual({
          protected: false,
          reason: 'no ruleset on trunk requires approval of the most recent push',
        });
      }
      for (const fresh of [
        { require_last_push_approval: true },
        { dismiss_stale_reviews_on_push: true, require_last_push_approval: true },
      ]) {
        const { api } = protectionApi([pr(7, 1, stale), pr(8, 1, fresh)], {
          7: { status: 200, bypass: 'never' },
          8: { status: 200, bypass: 'never' },
        });
        expect(await api.branchProtection('42', 'acme/web')).toEqual({ protected: true });
      }
    });

    it("branchProtection: bypassable rulesets don't count, one that isn't does", async () => {
      const both = protectionApi([pr(7), pr(8)], {
        7: { status: 200, bypass: 'always' },
        8: { status: 200, bypass: 'never' },
      });
      expect(await both.api.branchProtection('42', 'acme/web')).toEqual({ protected: true });
      const only = protectionApi([pr(7)], { 7: { status: 200, bypass: 'always' } });
      expect(await only.api.branchProtection('42', 'acme/web')).toEqual({
        protected: false,
        reason:
          'the Factory App can bypass every ruleset on trunk that requires an approving review',
      });
    });

    it('branchProtection: a GitHub error is unknown (not protected), never a throw', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { api } = protectionApi([pr(7)], { 7: { status: 500 } });
      const r = await api.branchProtection('42', 'acme/web');
      expect(r).toEqual({ protected: false, unknown: true, reason: 'GitHub: rulesets' });
      expect(JSON.stringify(r)).not.toContain('ghs_p');
      expect(log.mock.calls.flat().join(' ')).not.toContain('ghs_p');
      log.mockRestore();
    });

    it('branchProtection: a missing field is unknown', async () => {
      const noBypass = protectionApi([pr(7)], { 7: { status: 200 } });
      expect(await noBypass.api.branchProtection('42', 'acme/web')).toEqual({
        protected: false,
        unknown: true,
        reason: 'GitHub: rulesets',
      });
      const notList = protectionApi({ message: 'odd' } as unknown as unknown[], {});
      expect(await notList.api.branchProtection('42', 'acme/web')).toEqual({
        protected: false,
        unknown: true,
        reason: 'GitHub: rules',
      });
      // One ruleset the App can't bypass is enough, whatever another one answers.
      const mixed = protectionApi([pr(7), pr(8)], {
        7: { status: 200 },
        8: { status: 200, bypass: 'never' },
      });
      expect(await mixed.api.branchProtection('42', 'acme/web')).toEqual({ protected: true });
    });
  });
});
