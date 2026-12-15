// The fetch service client against a stubbed fetch: signed requests, 304, refusals and errors.

import { FETCH_META_HEADER, SIG_HEADER, TS_HEADER, verifyRequest } from '@nrvo/documents/service';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FetchServiceError, fetchService } from './fetchService.ts';

const env = { FETCH_URL: 'http://svc.test/', FETCH_SECRET: 's3cret' };
const req = {
  url: 'https://example.com/a',
  candidates: ['https://example.com/a'],
  allowHosts: ['example.com'],
  accept: ['text/html'],
  etag: null,
  lastModified: null,
};

function stub(res: Response) {
  const seen: Request[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    seen.push(new Request(input as string, init));
    return res;
  });
  return seen;
}

afterEach(() => vi.restoreAllMocks());

describe('fetchService', () => {
  it('signs its request and reads the bytes and their metadata', async () => {
    const meta = {
      finalUrl: 'https://example.com/a',
      contentType: 'text/html',
      etag: null,
      lastModified: null,
      sizeBytes: 2,
      sha256: 'x',
    };
    const seen = stub(
      new Response('hi', { headers: { [FETCH_META_HEADER]: JSON.stringify(meta) } }),
    );
    const got = await fetchService(env).fetch(req);
    expect(got).toEqual({ meta, bytes: new TextEncoder().encode('hi') });
    const [sent] = seen;
    expect(sent!.url).toBe('http://svc.test/fetch');
    const body = new Uint8Array(await sent!.arrayBuffer());
    expect(sent!.headers.get(TS_HEADER)).toBeTruthy();
    expect(sent!.headers.get(SIG_HEADER)).toBeTruthy();
    expect(await verifyRequest('s3cret', 'POST', '/fetch', body, sent!.headers)).toBe(true);
    expect(await verifyRequest('other', 'POST', '/fetch', body, sent!.headers)).toBe(false);
  });

  it('a 304 is unchanged', async () => {
    stub(new Response(null, { status: 304 }));
    expect(await fetchService(env).fetch(req)).toEqual({ unchanged: true });
  });

  it('a 422 is a FetchServiceError with its code and permanence', async () => {
    stub(
      Response.json(
        { code: 'robots', message: 'robots.txt disallows it', permanent: true },
        { status: 422 },
      ),
    );
    const e = await fetchService(env)
      .fetch(req)
      .catch((x) => x);
    expect(e).toBeInstanceOf(FetchServiceError);
    expect(e).toMatchObject({
      code: 'robots',
      message: 'robots.txt disallows it',
      permanent: true,
    });
  });

  it('a 502 or an unreachable service is a plain (retried) error', async () => {
    stub(
      Response.json(
        { code: 'upstream', message: 'upstream timed out', permanent: false },
        { status: 502 },
      ),
    );
    const e = await fetchService(env)
      .fetch(req)
      .catch((x) => x);
    expect(e).not.toBeInstanceOf(FetchServiceError);
    expect(e.message).toBe('upstream timed out');
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('connect ECONNREFUSED'));
    expect(
      (
        await fetchService(env)
          .feed({} as never)
          .catch((x) => x)
      ).message,
    ).toMatch(/unreachable: connect ECONNREFUSED/);
  });

  it('without FETCH_SECRET every call is refused as unconfigured, sending nothing', async () => {
    const seen = stub(new Response('x'));
    const e = await fetchService({ FETCH_URL: env.FETCH_URL })
      .extract(new Uint8Array(), 'text/html', '')
      .catch((x) => x);
    expect(e).toMatchObject({
      code: 'unconfigured',
      message: 'The fetch service is not configured.',
      permanent: true,
    });
    expect(seen).toEqual([]);
  });
});
