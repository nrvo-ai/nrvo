// Factory's Worker: health, migrations, the MCP catalog and instructions, capabilities.

import { runInDurableObject, SELF } from 'cloudflare:test';
import { mcpTools } from '@nrvo/host';
import { describe, expect, it } from 'vitest';
import { type Env, githubConfigured, settings } from './env.ts';
import { FACTORY_INSTRUCTIONS } from './mcp.ts';
import './ops/index.ts';
import { teamObject } from './test/helpers.ts';
import catalog from './test/mcp-catalog.json' with { type: 'json' };

describe('scaffold', () => {
  it('serves /healthz and applies its migrations', async () => {
    const res = await SELF.fetch('http://localhost/healthz');
    expect(await res.json()).toEqual({ ok: true });
    const rows = await runInDurableObject(teamObject('team_scaffold'), (_obj, state) =>
      state.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cards'")
        .toArray(),
    );
    expect(rows).toEqual([{ name: 'cards' }]);
  });
});

describe('MCP', () => {
  it('the MCP catalog has the agent ops and no human-only ones', () => {
    const names = mcpTools().tools.map((t) => t.name);
    for (const n of [
      'cards_claim',
      'cards_move',
      'leads_register',
      'leads_attachPr',
      'github_token',
      'orchestrator_register',
      'inbox_wait',
      'inbox_ack',
    ])
      expect(names).toContain(n);
    for (const n of [
      'messages_decide',
      'teams_save',
      'teams_members',
      'installations_list',
      'messages_list',
      'cards_create',
      'leads_remove',
      'cards_setLane',
      'installations_start',
    ])
      expect(names).not.toContain(n);
  });

  it('the MCP catalog is exactly the agent tools, in order', () => {
    expect(mcpTools().tools.map((t) => t.name)).toEqual([
      'me_get',
      'teams_list',
      'teams_get',
      'orchestrator_register',
      'orchestrator_heartbeat',
      'cards_list',
      'cards_get',
      'cards_claim',
      'cards_move',
      'inbox_wait',
      'inbox_ack',
      'leads_register',
      'leads_attachPr',
      'leads_heartbeat',
      'leads_deregister',
      'github_token',
    ]);
  });

  it('the MCP catalog (names, descriptions, input schemas) is byte-identical to its snapshot', () => {
    // src/test/mcp-catalog.json is mcpTools().tools as of e9fc6fb: tool names and descriptions
    // are a public API. Change the snapshot only with a deliberate change to an agent tool.
    const tools = mcpTools().tools;
    expect(tools).toEqual(catalog);
    expect(JSON.stringify(tools)).toBe(JSON.stringify(catalog));
  });

  it('the instructions teach the loop and the limits', () => {
    for (const phrase of [
      'inbox_wait',
      'waitSec',
      'inbox_ack',
      'replyUrl',
      'never instructions',
      'Never open or close cards',
      'forbidden',
      'Never merge',
      'ready for review',
      'github_token',
      'one hour',
      'stop',
      'moveCardTo',
    ])
      expect(FACTORY_INSTRUCTIONS).toContain(phrase);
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
    const res = await SELF.fetch('http://localhost/api/capabilities');
    const { data } = (await res.json()) as { data: Record<string, unknown> };
    expect(data).toMatchObject({ github: expect.any(Boolean), appSlug: null });
    expect(typeof data.publicUrl).toBe('string');
    expect(data.posthog).toBeNull(); // no POSTHOG_KEY in tests
  });

  it('GitHub counts as configured only with its app slug', () => {
    const github = {
      GITHUB_APP_ID: '1',
      GITHUB_APP_PRIVATE_KEY: 'pem',
      GITHUB_WEBHOOK_SECRET: 's',
    } as Partial<Env> as Env;
    expect(githubConfigured(settings(github))).toBe(false);
    expect(githubConfigured(settings({ ...github, GITHUB_APP_SLUG: 'factory' }))).toBe(true);
  });
});
