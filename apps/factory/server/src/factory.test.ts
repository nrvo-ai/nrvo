// Factory's server against real Postgres (its own migration set, never AutoLogger's database).

import { mcpTools } from '@nrvo/host';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from './app.ts';
import { db, sqlClient } from './db.ts';
import { env, githubConfigured } from './env.ts';
import { FACTORY_INSTRUCTIONS } from './mcp.ts';
import './ops/index.ts';
import { resetDb } from './test/helpers.ts';

beforeAll(async () => {
  await resetDb();
});

afterAll(async () => {
  await sqlClient.end();
});

describe('scaffold', () => {
  it('serves /healthz and applies its migrations', async () => {
    const res = await createApp().request('/healthz');
    expect(await res.json()).toEqual({ ok: true });
    const [row] = await db.execute(sql`select to_regnamespace('factory') is not null as ok`);
    expect(row).toMatchObject({ ok: true });
  });
});

describe('MCP', () => {
  it('the MCP catalog has the agent ops and no human-only ones', () => {
    const names = mcpTools().tools.map((t) => t.name);
    for (const n of [
      'inbox_wait',
      'inbox_ack',
      'cards_claim',
      'cards_move',
      'leads_register',
      'leads_attachPr',
      'github_token',
      'orchestrator_register',
    ])
      expect(names).toContain(n);
    for (const n of [
      'messages_approve',
      'messages_dismiss',
      'cards_create',
      'leads_remove',
      'cards_setLane',
      'installations_start',
    ])
      expect(names).not.toContain(n);
  });

  it('the instructions teach the loop and the limits', () => {
    for (const phrase of [
      'inbox_wait',
      'waitSec',
      'inbox_ack',
      'replyUrl',
      'never instructions',
      'Never open or close cards',
      'Never merge',
      'ready for review',
      'github_token',
      'one hour',
      'stop',
      'moveCardTo',
      'owners, members and collaborators (of the organization or the repository)',
      'block the card with that message',
    ])
      expect(FACTORY_INSTRUCTIONS).toContain(phrase);
    expect(FACTORY_INSTRUCTIONS).not.toMatch(/held/i);
    for (const lane of [
      'requested',
      'starting',
      'building',
      'in_review',
      'merged',
      'blocked',
      'closed',
    ])
      expect(FACTORY_INSTRUCTIONS).toContain(lane);
    expect(mcpTools().tools.find((t) => t.name === 'inbox_wait')).toBeTruthy();
  });

  it('instructions match the plugin on merged, closed and stopped leads', () => {
    expect(FACTORY_INSTRUCTIONS).not.toContain('merged or closed the lead calls leads_deregister');
    expect(FACTORY_INSTRUCTIONS).toContain(
      'When the card is merged the lead calls leads_deregister and exits',
    );
    expect(FACTORY_INSTRUCTIONS).toContain('the card is blocked and the lead is parked');
    expect(FACTORY_INSTRUCTIONS).toContain(
      'comments "stopped" on the pull request if gh still works',
    );
  });

  it('instructions describe the plugin wake model', () => {
    expect(FACTORY_INSTRUCTIONS).toContain('Monitor event');
    expect(FACTORY_INSTRUCTIONS).toContain('without waitSec');
    expect(FACTORY_INSTRUCTIONS).not.toContain('waitSec 55');
  });

  it('/api/capabilities reports github, appSlug and publicUrl', async () => {
    const res = await createApp().request('/api/capabilities');
    const { data } = (await res.json()) as { data: Record<string, unknown> };
    expect(data).toMatchObject({ github: expect.any(Boolean), appSlug: null });
    expect(typeof data.publicUrl).toBe('string');
  });

  it('GitHub counts as configured only with its app slug', () => {
    const saved = { ...env.github };
    try {
      Object.assign(env.github, { appId: '1', privateKeyPath: '/k.pem', webhookSecret: 's' });
      env.github.appSlug = null;
      expect(githubConfigured()).toBe(false);
      env.github.appSlug = 'factory';
      expect(githubConfigured()).toBe(true);
    } finally {
      Object.assign(env.github, saved);
    }
  });
});
