// The shared OAuth consent screen: what each state shows, and how the consent API is read.

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ConsentCopy, ConsentPanel, consentApi } from './consent';

const copy: ConsentCopy = {
  appName: 'Study',
  access: 'it can read your spaces.',
  footer: 'Every change it makes is logged.',
};
const user = { name: 'Ada', email: 'ada@example.com' };
const request = {
  clientName: 'Claude',
  redirectHost: 'claude.ai',
  scope: 'mcp',
  expiresAt: '2026-12-14T00:00:00Z',
};
const panel = (props: Partial<Parameters<typeof ConsentPanel>[0]>) =>
  renderToStaticMarkup(
    <ConsentPanel
      state={{ kind: 'ready', request, user }}
      copy={copy}
      deciding={null}
      error={null}
      onDecide={() => {}}
      {...props}
    />,
  );

describe('ConsentPanel', () => {
  it('ready shows client, app, user, return host and scope', () => {
    const html = panel({});
    for (const text of [
      'Connect an agent',
      'Claude wants to access Study as you',
      'Ada',
      'it can read your spaces.',
      'claude.ai',
      'mcp',
      'Every change it makes is logged.',
      'Approve',
      'Deny',
      'Signed in as ada@example.com',
    ])
      expect(html).toContain(text);
  });

  it('an empty scope shows a dash', () => {
    const html = panel({ state: { kind: 'ready', request: { ...request, scope: '' }, user } });
    expect(html).toContain('—');
  });

  it('a problem shows the message and how to start again', () => {
    const html = panel({ state: { kind: 'problem', message: 'This request expired.' } });
    expect(html).toContain('This request expired.');
    expect(html).toContain('Start connecting again from your app.');
    expect(html).not.toContain('Approve');
  });

  it('loading says so', () => {
    expect(panel({ state: { kind: 'loading' } })).toContain('Loading request…');
  });

  it('deciding disables both buttons and labels the choice', () => {
    const html = panel({ deciding: 'approve' });
    expect(html).toContain('Approving…');
    expect(html.match(/ disabled=""/g)?.length).toBe(2);
    expect(panel({}).match(/ disabled=""/g)).toBeNull();
  });

  it('an error from the decision is shown', () => {
    expect(panel({ error: 'Request expired.' })).toContain('Request expired.');
  });
});

describe('consentApi', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('consentApi unwraps data', async () => {
    const fetch = vi.fn(async () => Response.json({ ok: true, data: { clientName: 'Claude' } }));
    vi.stubGlobal('fetch', fetch);
    await expect(consentApi('abc')).resolves.toEqual({ clientName: 'Claude' });
    expect(fetch).toHaveBeenCalledWith(
      '/api/oauth/requests/abc',
      expect.objectContaining({ credentials: 'same-origin' }),
    );
  });

  it("consentApi throws the server's code", async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json(
        { ok: false, error: { code: 'not_found', message: 'Not found.' } },
        { status: 404 },
      ),
    );
    await expect(consentApi('abc')).rejects.toMatchObject({
      code: 'not_found',
      message: 'Not found.',
    });
  });

  it('consentApi reports a network failure', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline');
    });
    await expect(consentApi('abc')).rejects.toMatchObject({ code: 'network' });
  });

  it('consentApi reports a body that is not JSON', async () => {
    vi.stubGlobal('fetch', async () => new Response('<html>', { status: 502 }));
    await expect(consentApi('abc')).rejects.toMatchObject({
      code: 'network',
      message: 'Unexpected response (502).',
    });
  });
});
