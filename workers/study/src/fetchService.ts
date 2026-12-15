// The client of services/fetch: signed HTTP (@nrvo/documents/service) to FETCH_URL with
// FETCH_SECRET. A refusal (422) is a FetchServiceError whose `permanent` says whether a retry can
// help; an unreachable service, a 5xx or a 502 is a plain Error (the Workflow step retries it).
// Tests replace the client with setFetchServiceForTests.

import {
  type ExtractResult,
  FETCH_META_HEADER,
  type FeedRequest,
  type FeedResult,
  type FetchedMeta,
  type FetchRequest,
  FINAL_URL_HEADER,
  type ServiceError,
  signRequest,
} from '@nrvo/documents/service';
import type { Env } from './env.ts';

export interface FetchService {
  fetch(req: FetchRequest): Promise<{ unchanged: true } | { meta: FetchedMeta; bytes: Uint8Array }>;
  extract(bytes: Uint8Array, contentType: string, finalUrl: string): Promise<ExtractResult>;
  feed(req: FeedRequest): Promise<FeedResult>;
}

export class FetchServiceError extends Error {
  readonly code: string;
  readonly permanent: boolean;
  constructor(code: string, message: string, permanent: boolean) {
    super(message);
    this.name = 'FetchServiceError';
    this.code = code;
    this.permanent = permanent;
  }
}

let testService: FetchService | null = null;

/** Tests only: answer every fetchService(env) with `f` (null: the real client again). */
export function setFetchServiceForTests(f: FetchService | null): void {
  testService = f;
}

const notConfigured = () =>
  new FetchServiceError('unconfigured', 'The fetch service is not configured.', true);

/** The fetch service for this Worker's env. */
export function fetchService(env: Pick<Env, 'FETCH_URL' | 'FETCH_SECRET'>): FetchService {
  if (testService) return testService;
  const secret = env.FETCH_SECRET?.trim();
  const base = (env.FETCH_URL?.trim() || 'http://127.0.0.1:8790').replace(/\/$/, '');

  async function post(path: string, body: Uint8Array, headers: Record<string, string>) {
    if (!secret) throw notConfigured();
    const sig = await signRequest(secret, 'POST', path, body);
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { ...headers, ...sig },
        body,
      });
    } catch (e) {
      throw new Error(`The fetch service is unreachable: ${(e as Error).message}`);
    }
    if (res.status === 422) {
      const err = (await res.json().catch(() => null)) as ServiceError | null;
      throw new FetchServiceError(
        err?.code ?? 'refused',
        err?.message ?? 'The fetch service refused the request.',
        err?.permanent ?? true,
      );
    }
    if (res.status === 401) {
      await res.body?.cancel();
      throw new FetchServiceError(
        'unauthorized',
        'The fetch service refused this server’s signature (FETCH_SECRET differs).',
        true,
      );
    }
    if (res.status !== 200 && res.status !== 304) {
      const err = (await res.json().catch(() => null)) as ServiceError | null;
      throw new Error(err?.message ?? `The fetch service answered ${res.status}.`);
    }
    return res;
  }

  const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

  return {
    async fetch(req) {
      const res = await post('/fetch', json(req), { 'content-type': 'application/json' });
      if (res.status === 304) return { unchanged: true };
      const meta = JSON.parse(res.headers.get(FETCH_META_HEADER) ?? 'null') as FetchedMeta | null;
      if (!meta) throw new Error('The fetch service answered without its metadata.');
      return { meta, bytes: new Uint8Array(await res.arrayBuffer()) };
    },
    async extract(bytes, contentType, finalUrl) {
      const res = await post('/extract', bytes, {
        'content-type': contentType,
        [FINAL_URL_HEADER]: finalUrl,
      });
      return (await res.json()) as ExtractResult;
    },
    async feed(req) {
      const res = await post('/feed', json(req), { 'content-type': 'application/json' });
      return (await res.json()) as FeedResult;
    },
  };
}
