// The client of services/analysis: signed HTTP (@nrvo/kernel/sign) to ANALYSIS_URL with
// ANALYSIS_SECRET, answers checked against the contract (./contract.ts). Every failure is an
// AnalysisServiceError whose `permanent` says whether a retry can help: an error body follows the
// service's own `permanent` at any status, a 401 is permanent (the secrets differ), an unreachable
// service or a 5xx without an error body is transient. Tests replace the client with
// setAnalysisServiceForTests.

import { signRequest } from '@nrvo/kernel/sign';
import type { z } from 'zod';
import type { Env } from '../env.ts';
import {
  type EntitiesRequest,
  EntityHit,
  Id,
  Ingest,
  IngestRequest,
  MAX_ENTITY_IDS,
  QueryRequest,
  QueryResult,
  ReadRequest,
  ReadResult,
  Run,
  RunRequest,
  SchemaResult,
  ServiceError,
} from './contract.ts';

export interface AnalysisService {
  /** Search entities by ticker or name (`q`), or look them up by id (`ids`, aliases followed). */
  entities(req: EntitiesRequest): Promise<EntityHit[]>;
  /** Start a download of market data (idempotent by `key`); answers before it is done. */
  startIngest(req: IngestRequest): Promise<Ingest>;
  /** Start a run (idempotent by `key`). */
  startRun(req: RunRequest): Promise<Run>;
  getRun(runId: string): Promise<Run>;
  read(req: ReadRequest): Promise<ReadResult>;
  query(req: QueryRequest): Promise<QueryResult>;
  /** GET /schema: the tables `query` can see, with kinds and columns. */
  schema(): Promise<SchemaResult>;
}

export class AnalysisServiceError extends Error {
  readonly code: string;
  readonly permanent: boolean;
  constructor(code: string, message: string, permanent: boolean) {
    super(message);
    this.name = 'AnalysisServiceError';
    this.code = code;
    this.permanent = permanent;
  }
}

/**
 * Refusals an operator fixes, not the request (the secret differs, or a clock skew past the
 * signing window; the secret is not set): permanent for the call, but worth waiting out.
 */
export const OPERATOR_FIXES: ReadonlySet<string> = new Set(['bad_signature', 'unconfigured']);

export const DEFAULT_ANALYSIS_URL = 'http://127.0.0.1:8791';

/** How long a call may take before it counts as the service unreachable (transient). */
export const ANALYSIS_TIMEOUT_MS = 10_000;

let testService: AnalysisService | null = null;

/** Tests only: answer every analysisService(env) with `f` (null: the real client again). */
export function setAnalysisServiceForTests(f: AnalysisService | null): void {
  testService = f;
}

const enc = new TextEncoder();

/** The analysis service for this Worker's env. */
export function analysisService(
  env: Pick<Env, 'ANALYSIS_URL' | 'ANALYSIS_SECRET'>,
): AnalysisService {
  if (testService) return testService;
  const secret = env.ANALYSIS_SECRET?.trim();
  const base = (env.ANALYSIS_URL?.trim() || DEFAULT_ANALYSIS_URL).replace(/\/$/, '');

  async function call<T>(
    method: 'GET' | 'POST',
    path: string,
    answer: z.ZodType<T>,
    opts: { query?: URLSearchParams; body?: unknown } = {},
  ): Promise<T> {
    if (!secret)
      throw new AnalysisServiceError(
        'unconfigured',
        'The analysis service is not configured (ANALYSIS_SECRET is not set).',
        true,
      );
    const body = opts.body === undefined ? new Uint8Array() : enc.encode(JSON.stringify(opts.body));
    // The signature covers the path as sent, without the query string.
    const sig = await signRequest(secret, method, path, body);
    const qs = opts.query?.size ? `?${opts.query}` : '';
    let res: Response;
    try {
      res = await fetch(`${base}${path}${qs}`, {
        method,
        headers: { ...sig, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
        ...(method === 'POST' ? { body } : {}),
        signal: AbortSignal.timeout(ANALYSIS_TIMEOUT_MS),
      });
    } catch (e) {
      throw unreachable(e);
    }
    if (res.status === 401) {
      await res.body?.cancel();
      throw new AnalysisServiceError(
        'bad_signature',
        "The analysis service refused this server's signature (ANALYSIS_SECRET differs).",
        true,
      );
    }
    if (res.status !== 200) {
      const err = ServiceError.safeParse(await bodyOf(res));
      const message = err.success
        ? err.data.message
        : `The analysis service answered ${res.status}.`;
      const code = err.success ? err.data.code : `http_${res.status}`;
      // The service's error body says whether a retry can help; without one a 5xx is transient.
      const permanent = err.success ? err.data.permanent : res.status < 500;
      throw new AnalysisServiceError(code, message, permanent);
    }
    const parsed = answer.safeParse(await bodyOf(res));
    if (!parsed.success)
      throw new AnalysisServiceError(
        'bad_answer',
        `The analysis service answered ${method} ${path} in a shape this server does not know (contract mismatch).`,
        true,
      );
    return parsed.data;
  }

  return {
    async entities(req) {
      const query = new URLSearchParams();
      if ('ids' in req) {
        if (!req.ids.length || req.ids.length > MAX_ENTITY_IDS || !req.ids.every(isWireId))
          throw new AnalysisServiceError(
            'invalid_request',
            `ids: 1 to ${MAX_ENTITY_IDS} ids of [a-z0-9_].`,
            true,
          );
        query.set('ids', req.ids.join(','));
      } else {
        query.set('q', req.q);
        if (req.limit !== undefined) query.set('limit', String(req.limit));
      }
      if (req.asOf) query.set('asOf', req.asOf);
      return call('GET', '/entities', EntityHit.array(), { query });
    },
    startIngest: async (req) =>
      call('POST', '/ingests', Ingest, { body: wire(IngestRequest, req) }),
    startRun: async (req) => call('POST', '/runs', Run, { body: wire(RunRequest, req) }),
    async getRun(runId) {
      if (!isWireId(runId))
        throw new AnalysisServiceError('invalid_request', 'runId: [a-z0-9_]+.', true);
      return call('GET', `/runs/${runId}`, Run);
    },
    read: async (req) => call('POST', '/read', ReadResult, { body: wire(ReadRequest, req) }),
    query: async (req) => call('POST', '/query', QueryResult, { body: wire(QueryRequest, req) }),
    schema: () => call('GET', '/schema', SchemaResult),
  };
}

/** A request body as the contract defines it (defaults filled), or a permanent refusal. */
function wire<T>(schema: z.ZodType<T>, req: unknown): T {
  const parsed = schema.safeParse(req);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new AnalysisServiceError(
    'invalid_request',
    `Not a valid request for the analysis service: ${issue?.path.join('.') || 'body'}: ${issue?.message}`,
    true,
  );
}

/** A failed or timed-out fetch: transient. */
function unreachable(e: unknown): AnalysisServiceError {
  const timedOut = (e as Error)?.name === 'TimeoutError';
  return new AnalysisServiceError(
    'unreachable',
    timedOut
      ? `The analysis service did not answer within ${ANALYSIS_TIMEOUT_MS / 1000} s.`
      : `The analysis service is unreachable: ${(e as Error)?.message}`,
    false,
  );
}

/** The answer's JSON (undefined: not JSON); a timeout while reading it is transient. */
async function bodyOf(res: Response): Promise<unknown> {
  try {
    return JSON.parse(await res.text());
  } catch (e) {
    if (e instanceof SyntaxError) return undefined;
    throw unreachable(e);
  }
}

/** Whether `id` can go on the wire as an id. */
export const isWireId = (id: string): boolean => Id.safeParse(id).success;
