// The GitHub Workflows end to end in the pool's Workflows runtime: a delivery posted to
// /hooks/github starts GitHubEventFlow (instance id = delivery id), which waits for an unclaimed
// installation's claim, applies once and schedules PrCheckFlow.

import { env, introspectWorkflowInstance, SELF } from 'cloudflare:test';
import { createHmac } from 'node:crypto';
import { changes, unavailable } from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useGitHub } from '../github/api.ts';
import { type FakeGitHub, fakeGitHub } from '../github/fake.ts';
import { fx, type Payload } from '../github/fixtures/index.ts';
import { handleGitHubSetup } from '../github/setup.ts';
import { AccountObject } from '../objects/account.ts';
import { TeamObject } from '../objects/team.ts';
import {
  appliedDeliveries,
  cards,
  claimWaiters,
  installations,
  leads,
  messages,
  repos,
  webhookDeliveries,
} from '../schema.ts';
import {
  account,
  call,
  cookieOf,
  idIn,
  inAccount,
  inlineStep,
  inTeam,
  setAccountSetting,
  signUp,
} from '../test/helpers.ts';
import { CLAIM_TIMEOUT_MS, githubEventSteps, isWaitTimeout, type Steps } from './github-event.ts';

const SECRET = 'whsec_test';
let gh: FakeGitHub;

beforeEach(() => {
  gh = fakeGitHub();
  useGitHub(gh);
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Post `body` as GitHub delivery `deliveryId` (the response body is read). */
async function deliver(event: string, body: Payload, deliveryId: string) {
  const raw = JSON.stringify(body);
  const res = await SELF.fetch('http://localhost/hooks/github', {
    method: 'POST',
    body: raw,
    headers: {
      'X-GitHub-Event': event,
      'X-GitHub-Delivery': deliveryId,
      'X-Hub-Signature-256': `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}`,
    },
  });
  await res.text();
  return res.status;
}

async function teamOf(email: string) {
  const actor = await signUp(email);
  const [team] = await call(actor, 'teams.list', {});
  return { actor, teamId: team.id as string };
}

/** Installation 42 claimed by a new team, with nrvo-ai/web (GitHub id 1001). */
async function claimedTeam(email: string) {
  const t = await teamOf(email);
  await inAccount((db) =>
    db.insert(installations).values({
      id: '42',
      teamId: t.teamId,
      accountLogin: 'nrvo-ai',
      accountType: 'Organization',
    }),
  );
  const repoId = idIn(t.teamId, 'repo');
  await inTeam(t.teamId, (db) =>
    db
      .insert(repos)
      .values({ id: repoId, githubId: '1001', installationId: '42', fullName: 'nrvo-ai/web' }),
  );
  return { ...t, repoId };
}

const cardChanges = (teamId: string) =>
  inTeam(teamId, (db) => db.select().from(changes).where(eq(changes.entity, 'card')));

describe('GitHub Workflows', () => {
  it('duplicate delivery applied once', async () => {
    const { teamId } = await claimedTeam('dup@x.io');
    await using flow = await introspectWorkflowInstance(env.GITHUB_EVENT_FLOW, 'dup-1');
    expect(await deliver('issues', fx('issues'), 'dup-1')).toBe(202);
    expect(await deliver('issues', fx('issues'), 'dup-1')).toBe(200);
    await flow.waitForStatus('complete');
    expect(await flow.getOutput()).toBe('issues.opened: card');
    expect(await cardChanges(teamId)).toHaveLength(1);
    expect(await inTeam(teamId, (db) => db.select().from(cards))).toHaveLength(1);
    // Applied: the stored payload is gone, the delivery id stays.
    expect(await account().delivery('dup-1')).toBeNull();
    expect(await account().deliveryInfo('dup-1')).toEqual({
      event: 'issues',
      installationId: '42',
      receivedAt: expect.any(Number),
    });
  });

  it('unclaimed installation waits for the claim', async () => {
    const { actor, teamId } = await teamOf('wait@x.io');
    await setAccountSetting('GITHUB_APP_SLUG', 'factory-test');
    await using flow = await introspectWorkflowInstance(env.GITHUB_EVENT_FLOW, 'early-1');
    expect(await deliver('issues', fx('issues'), 'early-1')).toBe(202);
    expect(await flow.waitForStepResult({ name: 'await claim' })).toMatchObject({ teamId: null });
    // Waiting: listed among the installation's claim waiters, nothing applied.
    expect(await inAccount((db) => db.select().from(claimWaiters))).toMatchObject([
      { installationId: '42', instanceId: 'early-1' },
    ]);
    const { status } = await (await env.GITHUB_EVENT_FLOW.get('early-1')).status();
    expect(['running', 'waiting']).toContain(status);
    expect(await cardChanges(teamId)).toHaveLength(0);

    // The admin installs the App: GitHub sends them back, the claim wakes the waiting event.
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    gh.installationRepos.set('42', [{ id: '1001', fullName: 'nrvo-ai/web' }]);
    const { installUrl } = await call(actor, 'installations.start', { teamId });
    const state = new URL(installUrl).searchParams.get('state');
    const res = await handleGitHubSetup(
      new Request(`http://x/github/setup?installation_id=42&code=c&state=${state}`, {
        headers: { cookie: await cookieOf(actor) },
      }),
      env,
    );
    expect(res.headers.get('location')).toBe('/setup?installed=42');

    await flow.waitForStatus('complete');
    expect(await inAccount((db) => db.select().from(claimWaiters))).toEqual([]);
    expect(await cardChanges(teamId)).toHaveLength(1);
    expect(await inTeam(teamId, (db) => db.select().from(cards))).toMatchObject([
      { title: 'Add dark mode', lane: 'requested' },
    ]);
  });

  it('retry does not repeat a finished step', async () => {
    const { teamId } = await claimedTeam('retry@x.io');
    const teamLookups = vi.spyOn(AccountObject.prototype, 'teamOfInstallation');
    const applies = vi.spyOn(TeamObject.prototype, 'applyGitHubEvent');
    // The apply fails once (GitHub cannot say whether the author is an org member), then works:
    // alice is a private member, so her request makes a card.
    gh.orgMembers.add('nrvo-ai:alice');
    const isOrgMember = gh.isOrgMember;
    let down = true;
    gh.isOrgMember = async (...args) => {
      if (down) {
        down = false;
        throw unavailable('GitHub could not be reached (fake).');
      }
      return isOrgMember(...args);
    };
    await using flow = await introspectWorkflowInstance(env.GITHUB_EVENT_FLOW, 'retry-1');
    const body = fx('issues', (p) => {
      p.issue.author_association = 'CONTRIBUTOR';
    });
    expect(await deliver('issues', body, 'retry-1')).toBe(202);
    await flow.waitForStatus('complete');
    expect(applies).toHaveBeenCalledTimes(2);
    expect(teamLookups).toHaveBeenCalledTimes(1);
    expect(await cardChanges(teamId)).toHaveLength(1);
  }, 30_000);

  it('permanent error is not retried', async () => {
    await claimedTeam('permanent@x.io');
    const applies = vi.spyOn(TeamObject.prototype, 'applyGitHubEvent');
    // A delivery that is not JSON can never be applied.
    expect(await account().recordDelivery('bad-1', 'issues', 'not json', '42')).toBe(true);
    await using flow = await introspectWorkflowInstance(env.GITHUB_EVENT_FLOW, 'bad-1');
    await env.GITHUB_EVENT_FLOW.create({ id: 'bad-1', params: { deliveryId: 'bad-1' } });
    await flow.waitForStatus('errored');
    expect(applies).toHaveBeenCalledTimes(1);
  });

  it('pr check runs after its delay', async () => {
    const { actor, teamId, repoId } = await claimedTeam('check@x.io');
    // A lead on PR 7.
    const cardId = idIn(teamId, 'card');
    const leadId = idIn(teamId, 'lead');
    await inTeam(teamId, async (db) => {
      await db.insert(cards).values({
        id: cardId,
        teamId,
        repoId,
        title: 'Login',
        source: 'web',
        lane: 'building',
        leadId,
      });
      await db.insert(leads).values({
        id: leadId,
        teamId,
        userId: actor.user.id,
        cardId,
        feature: 'login',
        label: 'lead:login',
        branch: 'lead/login',
        prNumber: 7,
        keyHash: idIn(teamId, 'k'),
        host: 'box',
        tmuxSession: 'login',
      });
    });
    gh.pulls.set('nrvo-ai/web#7', {
      number: 7,
      state: 'open',
      draft: false,
      merged: false,
      mergeable: false,
      headSha: 'b0b',
      headRepoFullName: 'nrvo-ai/web',
      headRef: 'lead/login',
      labels: [],
    });
    await using event = await introspectWorkflowInstance(env.GITHUB_EVENT_FLOW, 'sync-1');
    await using check = await introspectWorkflowInstance(env.PR_CHECK_FLOW, 'sync-1-check-0');
    await check.modify(async (m) => {
      await m.disableSleeps();
    });
    const synchronize = fx('pull_request', (p) => {
      p.action = 'synchronize';
      p.pull_request.state = 'open';
      p.pull_request.merged = false;
    });
    expect(await deliver('pull_request', synchronize, 'sync-1')).toBe(202);
    await event.waitForStatus('complete');
    await check.waitForStatus('complete');
    expect(await check.getOutput()).toBe('#7: mergeable false, told the lead');
    expect(
      await inTeam(teamId, (db) => db.select().from(messages).where(eq(messages.kind, 'conflict'))),
    ).toMatchObject([{ leadId, state: 'pending' }]);
  });

  it('a claim whose wake-up never arrives is applied after the next bounded wait', async () => {
    const { teamId } = await claimedTeam('lost-wake@x.io');
    await using flow = await introspectWorkflowInstance(env.GITHUB_EVENT_FLOW, 'lost-1');
    await flow.modify(async (m) => {
      // Unclaimed when the event came; claimed meanwhile, but its installation-claimed event is
      // lost (a failed sendEvent, a crash after the claim): the first wait runs out.
      const now = Date.now();
      await m.mockStepResult(
        { name: 'team' },
        { event: 'issues', installationId: '42', receivedAt: now, teamId: null },
      );
      await m.mockStepResult({ name: 'await claim' }, { teamId: null, now });
      await m.forceEventTimeout({ name: 'claimed 1' });
    });
    expect(await deliver('issues', fx('issues'), 'lost-1')).toBe(202);
    await flow.waitForStatus('complete');
    // Looked up again after the wait: the claim is found and the event applied.
    expect(await flow.waitForStepResult({ name: 'claim check 1' })).toMatchObject({ teamId });
    expect(await flow.getOutput()).toBe('issues.opened: card');
    expect(await cardChanges(teamId)).toHaveLength(1);
  });

  it('a claim after the 7-day cap finds the event forgotten', async () => {
    const { actor, teamId } = await teamOf('too-late@x.io');
    // Never claimed: the first wait runs out, and the look-up after it finds the 7 days over (its
    // clock reading is set past the cap), so no wait depends on real time.
    const body = JSON.stringify(fx('issues'));
    expect(await account().recordDelivery('late-1', 'issues', body, '42')).toBe(true);
    const [row] = await inAccount((db) =>
      db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, 'late-1')),
    );
    const receivedAt = row!.receivedAt;
    await using flow = await introspectWorkflowInstance(env.GITHUB_EVENT_FLOW, 'late-1');
    await flow.modify(async (m) => {
      await m.forceEventTimeout({ name: 'claimed 1' });
      await m.mockStepResult(
        { name: 'claim check 1' },
        { teamId: null, now: receivedAt.getTime() + CLAIM_TIMEOUT_MS },
      );
    });
    await env.GITHUB_EVENT_FLOW.create({ id: 'late-1', params: { deliveryId: 'late-1' } });
    await flow.waitForStatus('complete');
    expect(await flow.getOutput()).toBe('skipped: unclaimed installation');
    // Its waiter row and payload are gone.
    expect(await inAccount((db) => db.select().from(claimWaiters))).toEqual([]);
    expect(await account().delivery('late-1')).toBeNull();

    // The claim comes now: nothing waits for it, nothing is applied.
    gh.userToken = 'tok';
    gh.admins.add('tok:42');
    await setAccountSetting('GITHUB_APP_SLUG', 'factory-test');
    const { installUrl } = await call(actor, 'installations.start', { teamId });
    const state = new URL(installUrl).searchParams.get('state');
    const res = await handleGitHubSetup(
      new Request(`http://x/github/setup?installation_id=42&code=c&state=${state}`, {
        headers: { cookie: await cookieOf(actor) },
      }),
      env,
    );
    expect(res.headers.get('location')).toBe('/setup?installed=42');
    expect(await cardChanges(teamId)).toHaveLength(0);
  });

  it('a failure while waiting that is not a timeout fails the step, not the event', async () => {
    await teamOf('wait-error@x.io');
    expect(
      await account().recordDelivery('werr-1', 'issues', JSON.stringify(fx('issues')), '42'),
    ).toBe(true);
    const step: Steps = {
      ...inlineStep,
      waitForEvent: (async () => {
        throw new Error('engine unavailable');
      }) as Steps['waitForEvent'],
    };
    await expect(githubEventSteps(env, 'werr-1', 'werr-1', step)).rejects.toThrow(
      /engine unavailable/,
    );
    // Not taken for a timeout: the payload is kept and the instance still waits for the claim.
    expect(await account().delivery('werr-1')).not.toBeNull();
    expect(await inAccount((db) => db.select().from(claimWaiters))).toMatchObject([
      { instanceId: 'werr-1' },
    ]);
  });

  it('an apply step that fails after its op committed is not applied twice when run again', async () => {
    const { teamId } = await claimedTeam('retry@x.io');
    const raw = JSON.stringify(fx('issues'));
    expect(await account().recordDelivery('retry-1', 'issues', raw, '42')).toBe(true);
    // The apply step's op commits, then the step fails (its result is lost) and is retried.
    let applyRuns = 0;
    const lostOnce: Steps = {
      ...inlineStep,
      do: (async (name: string, a: unknown, b: unknown) => {
        const fn = (typeof a === 'function' ? a : b) as () => Promise<unknown>;
        if (name !== 'apply') return fn();
        // First attempt: the op commits, then the step fails before its result is kept.
        applyRuns++;
        await fn();
        // The retry runs the step again.
        applyRuns++;
        return fn();
      }) as Steps['do'],
    };
    expect(await githubEventSteps(env, 'retry-1', 'retry-1', lostOnce)).toBe('issues.opened: card');
    expect(applyRuns).toBe(2);
    expect(await inTeam(teamId, (db) => db.select().from(cards))).toHaveLength(1);
    expect(await cardChanges(teamId)).toHaveLength(1);

    // A later step fails and the whole flow runs again (apply included): still applied once.
    expect(await account().recordDelivery('retry-2', 'issues', raw, '42')).toBe(true);
    const failForget: Steps = {
      ...inlineStep,
      do: (async (name: string, a: unknown, b: unknown) => {
        if (name === 'forget') throw new Error('engine unavailable');
        return (typeof a === 'function' ? a : (b as () => unknown))();
      }) as Steps['do'],
    };
    await expect(githubEventSteps(env, 'retry-2', 'retry-2', failForget)).rejects.toThrow(
      /engine unavailable/,
    );
    const applied = await inTeam(teamId, (db) => db.select().from(appliedDeliveries));
    expect(applied.map((r) => r.deliveryId).sort()).toEqual(['retry-1', 'retry-2']);
    const cardsAfterFirst = await inTeam(teamId, (db) => db.select().from(cards));
    expect(await githubEventSteps(env, 'retry-2', 'retry-2', inlineStep)).toBe(
      (applied.find((r) => r.deliveryId === 'retry-2')!.result as { summary: string }).summary,
    );
    expect(await inTeam(teamId, (db) => db.select().from(cards))).toEqual(cardsAfterFirst);
    expect(await inTeam(teamId, (db) => db.select().from(appliedDeliveries))).toHaveLength(2);
  });

  describe('isWaitTimeout', () => {
    it("accepts open-compute's WORKFLOW_EVENT_TIMEOUT", () => {
      // As open-compute's runner throws it (workflowError in workflows/codec.ts).
      const e = new Error('WORKFLOW_EVENT_TIMEOUT');
      e.stack = 'Error: WORKFLOW_EVENT_TIMEOUT';
      expect(isWaitTimeout(e)).toBe(true);
    });

    it("accepts Cloudflare's and miniflare's WorkflowTimeoutError", () => {
      const e = new Error('Execution timed out after 3600000ms');
      e.name = 'WorkflowTimeoutError';
      expect(isWaitTimeout(e)).toBe(true);
      // Its name may not survive serialization; the message still says so.
      expect(isWaitTimeout(new Error('Execution timed out after 5ms'))).toBe(true);
      expect(isWaitTimeout({ name: 'WorkflowTimeoutError', message: '' })).toBe(true);
    });

    it('takes no other error for a timeout', () => {
      expect(isWaitTimeout(new Error('engine unavailable'))).toBe(false);
      expect(isWaitTimeout(new Error('WORKFLOW_STEP_TIMEOUT'))).toBe(false);
      expect(isWaitTimeout(new Error('WORKFLOW_RUNTIME_UNAVAILABLE'))).toBe(false);
      expect(isWaitTimeout(undefined)).toBe(false);
      expect(isWaitTimeout('boom')).toBe(false);
    });
  });
});
