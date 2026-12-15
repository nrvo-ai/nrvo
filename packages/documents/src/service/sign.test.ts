import { describe, expect, it } from 'vitest';
import { SIGN_SKEW_MS, signRequest, verifyRequest } from './sign.ts';

const body = new TextEncoder().encode('{"url":"https://example.com/"}');
const now = 1_800_000_000_000;

async function signed(secret = 's3cret', b = body, at = now) {
  return new Headers(await signRequest(secret, 'POST', '/fetch', b, at));
}

describe('signed requests', () => {
  it('verifies its own signature', async () =>
    expect(await verifyRequest('s3cret', 'POST', '/fetch', body, await signed(), now)).toBe(true));

  it('refuses a changed body', async () => {
    const other = new TextEncoder().encode('{"url":"https://evil.example/"}');
    expect(await verifyRequest('s3cret', 'POST', '/fetch', other, await signed(), now)).toBe(false);
  });

  it('refuses another path or method', async () => {
    const h = await signed();
    expect(await verifyRequest('s3cret', 'POST', '/feed', body, h, now)).toBe(false);
    expect(await verifyRequest('s3cret', 'GET', '/fetch', body, h, now)).toBe(false);
  });

  it('refuses a timestamp 301 s old (a replay)', async () =>
    expect(
      await verifyRequest(
        's3cret',
        'POST',
        '/fetch',
        body,
        await signed(),
        now + SIGN_SKEW_MS + 1000,
      ),
    ).toBe(false));

  it('refuses another secret', async () =>
    expect(await verifyRequest('other', 'POST', '/fetch', body, await signed(), now)).toBe(false));

  it('refuses missing or malformed headers', async () => {
    expect(await verifyRequest('s3cret', 'POST', '/fetch', body, new Headers(), now)).toBe(false);
    const h = await signed();
    h.set('x-nrvo-sig', 'zz');
    expect(await verifyRequest('s3cret', 'POST', '/fetch', body, h, now)).toBe(false);
  });
});
