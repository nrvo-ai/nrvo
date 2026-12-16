// The analysis client against a fake fetch: the contract fixtures parse with the zod mirror,
// requests are signed, and failures say whether a retry can help.

/// <reference types="vite/client" />

import { SIG_HEADER, TS_HEADER, verifyRequest } from '@nrvo/kernel/sign';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AnalysisServiceError, analysisService } from './client.ts';
import {
  AuthoredId,
  AuthoredSnapshot,
  Id,
  Ingest,
  IngestRequest,
  ReadRequest,
  RunRequest,
} from './contract.ts';

const env = { ANALYSIS_URL: 'http://analysis.test/', ANALYSIS_SECRET: 's3cret' };

/** The seed format of entities.json (not a wire message): its ids must be wire ids. */
const SeedEntities = z.array(
  z.object({ id: Id, kind: z.string(), attrs: z.array(z.record(z.string(), z.string())) }),
);

const SCHEMAS: Record<string, z.ZodType> = {
  'entities.json': SeedEntities,
  'ingest-request.json': IngestRequest,
  'ingest.json': Ingest,
  'read-request.json': ReadRequest,
  'run-request.json': RunRequest,
  'snapshot.json': AuthoredSnapshot,
};

const fixtures = import.meta.glob('../../../../services/analysis/contract-fixtures/*.json', {
  eager: true,
  import: 'default',
});

function stub(res: () => Response) {
  const seen: Request[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    seen.push(new Request(input as string, init));
    return res();
  });
  return seen;
}

const run = {
  runId: 'r_1',
  key: 'k_1',
  owner: 'team_7k2m9q4x1c0zab',
  scope: 'full',
  baseRunId: null,
  snapshotSeq: 7,
  snapshotAt: '2026-12-15T22:00:00.000Z',
  status: 'queued',
  startedAt: '2026-12-15T22:00:00.000Z',
  finishedAt: null,
  error: null,
  orphans: [],
};

afterEach(() => vi.restoreAllMocks());

describe('analysis contract', () => {
  it('contract fixtures parse', () => {
    const names = Object.keys(fixtures).map((p) => p.split('/').pop()!);
    expect(names.sort()).toEqual(Object.keys(SCHEMAS).sort());
    for (const [path, value] of Object.entries(fixtures)) {
      const name = path.split('/').pop()!;
      const parsed = SCHEMAS[name]!.safeParse(value);
      expect(parsed.error?.issues ?? [], name).toEqual([]);
    }
  });
});

describe('IngestRequest', () => {
  it('never takes an empty source list, or symbols with allSymbols', () => {
    expect(IngestRequest.parse({ key: 'k_1' })).toEqual({
      key: 'k_1',
      sources: null,
      symbols: null,
      allSymbols: false,
    });
    for (const bad of [{ sources: [] }, { symbols: [] }, { symbols: ['AAPL'], allSymbols: true }])
      expect(IngestRequest.safeParse({ key: 'k_1', ...bad }).success).toBe(false);
  });
});

describe('AuthoredId', () => {
  it("takes any [a-z0-9_.] id of 1 to 128 characters, not only newScopedId's layout", () => {
    for (const ok of ['exp_desk.team_7k2m9q4x1c0zab.0000000000000a', 'x_zim_wmt', 'a'.repeat(128)])
      expect(AuthoredId.safeParse(ok).success, ok).toBe(true);
    for (const bad of ['', 'a'.repeat(129), 'Exp_Upper', 'lbl/desk', 'lbl-desk'])
      expect(AuthoredId.safeParse(bad).success, bad).toBe(false);
  });
});

describe('analysisService', () => {
  it('requests are signed', async () => {
    const seen = stub(() => Response.json(run));
    const snapshot = (fixtures as Record<string, unknown>)[
      '../../../../services/analysis/contract-fixtures/snapshot.json'
    ];
    const got = await analysisService(env).startRun({
      key: 'k_1',
      owner: 'team_7k2m9q4x1c0zab',
      scope: 'full',
      snapshot: snapshot as AuthoredSnapshot,
    });
    expect(got).toEqual(run);
    const [post] = seen;
    expect(post!.url).toBe('http://analysis.test/runs');
    const body = new Uint8Array(await post!.arrayBuffer());
    expect(JSON.parse(new TextDecoder().decode(body))).toMatchObject({
      key: 'k_1',
      owner: 'team_7k2m9q4x1c0zab',
      baseRunId: null,
      afterIngest: null,
    });
    expect(await verifyRequest('s3cret', 'POST', '/runs', body, post!.headers)).toBe(true);
    expect(await verifyRequest('other', 'POST', '/runs', body, post!.headers)).toBe(false);

    // A GET signs its path without the query string, over an empty body.
    vi.restoreAllMocks();
    const gets = stub(() => Response.json([]));
    await analysisService(env).entities({ ids: ['e_a', 'e_b'], asOf: '2024-01-02' });
    const [get] = gets;
    expect(get!.url).toBe('http://analysis.test/entities?ids=e_a%2Ce_b&asOf=2024-01-02');
    expect(get!.headers.get(TS_HEADER)).toBeTruthy();
    expect(get!.headers.get(SIG_HEADER)).toBeTruthy();
    expect(await verifyRequest('s3cret', 'GET', '/entities', new Uint8Array(), get!.headers)).toBe(
      true,
    );
  });

  it('startIngest posts the request with its defaults', async () => {
    const ingest = (fixtures as Record<string, unknown>)[
      '../../../../services/analysis/contract-fixtures/ingest.json'
    ];
    const seen = stub(() => Response.json(ingest));
    expect(await analysisService(env).startIngest({ key: 'nightly_20261215' })).toEqual(ingest);
    expect(seen[0]!.url).toBe('http://analysis.test/ingests');
    expect(await seen[0]!.json()).toEqual({
      key: 'nightly_20261215',
      sources: null,
      symbols: null,
      allSymbols: false,
    });
  });

  it('the signature mismatch message names ANALYSIS_SECRET', async () => {
    stub(() =>
      Response.json(
        {
          code: 'bad_signature',
          message: 'The request signature is missing or invalid.',
          permanent: true,
        },
        { status: 401 },
      ),
    );
    const e = await analysisService(env)
      .getRun('r_1')
      .catch((x) => x);
    expect(e).toBeInstanceOf(AnalysisServiceError);
    expect(e).toMatchObject({ permanent: true });
    expect(e.message).toBe(
      "The analysis service refused this server's signature (ANALYSIS_SECRET differs).",
    );
  });

  it('an error body says whether a retry can help, at any status', async () => {
    const answer = { res: new Response() };
    stub(() => answer.res);
    const fail = () =>
      analysisService(env)
        .read({ name: 'run.orphans', owner: 'team_7k2m9q4x1c0zab' })
        .catch((x) => x);

    answer.res = Response.json(
      { code: 'read_failed', message: 'could not open', permanent: false },
      { status: 503 },
    );
    expect(await fail()).toMatchObject({ code: 'read_failed', permanent: false });
    // mask_leak is a 500 that will never succeed: not retried.
    answer.res = Response.json(
      { code: 'mask_leak', message: 'a real id reached a masked result', permanent: true },
      { status: 500 },
    );
    expect(await fail()).toMatchObject({ code: 'mask_leak', permanent: true });
    // Without an error body a 5xx is transient, another status permanent.
    answer.res = new Response('oops', { status: 500 });
    expect(await fail()).toMatchObject({ code: 'http_500', permanent: false });
    answer.res = new Response('nope', { status: 404 });
    expect(await fail()).toMatchObject({ code: 'http_404', permanent: true });

    answer.res = Response.json(
      { code: 'unknown_read', message: 'no such read', permanent: true },
      { status: 422 },
    );
    expect(await fail()).toMatchObject({
      code: 'unknown_read',
      message: 'no such read',
      permanent: true,
    });
    answer.res = Response.json(
      { code: 'no_run', message: 'no done run yet', permanent: false },
      { status: 422 },
    );
    expect(await fail()).toMatchObject({ code: 'no_run', permanent: false });

    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('connection refused'));
    expect(await fail()).toMatchObject({ code: 'unreachable', permanent: false });
  });

  it('a call that times out is transient', async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      signals.push(init?.signal);
      throw new DOMException('The operation timed out.', 'TimeoutError');
    });
    const e = await analysisService(env)
      .getRun('r_1')
      .catch((x) => x);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(e).toBeInstanceOf(AnalysisServiceError);
    expect(e).toMatchObject({ code: 'unreachable', permanent: false });
    expect(e.message).toBe('The analysis service did not answer within 10 s.');
  });

  it('without ANALYSIS_SECRET nothing is sent', async () => {
    const seen = stub(() => Response.json([]));
    const e = await analysisService({})
      .entities({ q: 'zim' })
      .catch((x) => x);
    expect(e).toMatchObject({ code: 'unconfigured', permanent: true });
    expect(seen).toEqual([]);
  });
});
