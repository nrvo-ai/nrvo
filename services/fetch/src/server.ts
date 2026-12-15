// services/fetch: what a Worker cannot do safely for Study's documents. DNS-checked fetching
// (guardedFetch) with the allowlist and robots.txt on every hop, extraction of hostile bytes in a
// worker thread (extractIsolated), and feed parsing. Every route but /healthz takes a signed
// request (sign.ts); request bodies and the secret are never logged.

import { createHash } from 'node:crypto';
import http from 'node:http';
import { ExtractRefused } from '@nrvo/documents/extract';
import { extractIsolated } from '@nrvo/documents/extractRun';
import { parseFeed } from '@nrvo/documents/feeds';
import {
  DEFAULT_USER_AGENT,
  type FetchPolicy,
  FetchRefused,
  type FetchResult,
  guardedFetch,
  type Resolver,
} from '@nrvo/documents/net';
import { robotsAllows } from '@nrvo/documents/robots';
import {
  type ExtractResult,
  FETCH_META_HEADER,
  type FeedRequest,
  type FeedResult,
  type FetchedMeta,
  type FetchRequest,
  FINAL_URL_HEADER,
  type ServiceError,
  verifyRequest,
} from '@nrvo/documents/service';
import { arxivQueryUrl, hostMatches } from '@nrvo/documents/workers/urls';
import { waitSlot } from './spacing.ts';

export interface FetchServerOptions {
  secret: string;
  userAgent?: string;
  resolver?: Resolver;
  allowAddress?: (address: string) => boolean;
  /** Spacing of arXiv API calls (default 3000 ms). */
  arxivIntervalMs?: number;
  /** Tests only: where arXiv API queries go instead of https://export.arxiv.org. */
  arxivApiOrigin?: string;
}

const MAX_BODY = 26 * 1024 * 1024;
const ARXIV_API_HOST = 'export.arxiv.org';

/** Refusals that the same request would meet again: not worth a retry. */
export const PERMANENT_CODES: ReadonlySet<string> = new Set([
  'host',
  'scheme',
  'credentials',
  'address',
  'content_type',
  'too_large',
  'robots',
  'http_404',
  'http_410',
  'http_401',
  'http_403',
]);

const FEED_CONTENT_TYPES = [
  'application/rss+xml',
  'application/atom+xml',
  'application/rdf+xml',
  'application/xml',
  'text/xml',
  'text/html',
];

class HttpError extends Error {
  readonly status: number;
  readonly body: ServiceError;
  constructor(status: number, body: ServiceError) {
    super(body.message);
    this.status = status;
    this.body = body;
  }
}

const refused = (e: FetchRefused, message = e.message) =>
  new HttpError(422, { code: e.code, message, permanent: PERMANENT_CODES.has(e.code) });

function readBody(req: http.IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(
          new HttpError(413, { code: 'too_large', message: 'Body too large.', permanent: true }),
        );
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

function parseJson<T>(bytes: Uint8Array): T {
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    throw new HttpError(400, {
      code: 'bad_request',
      message: 'Body is not JSON.',
      permanent: true,
    });
  }
}

function headersOf(req: http.IncomingMessage): Headers {
  const h = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') h.set(k, v);
  return h;
}

export function createFetchServer(opts: FetchServerOptions): http.Server {
  const userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
  const arxivInterval = opts.arxivIntervalMs ?? 3000;

  /** The fetch policy: `allowHosts` on every hop and robots.txt in onHop, except exempt hosts. */
  function policyFor(allowHosts: string[], robotsExempt: string[] = []): FetchPolicy {
    const base: FetchPolicy = {
      allowHost: (h) => allowHosts.some((d) => hostMatches(h, d)),
      userAgent,
      ...(opts.resolver ? { resolver: opts.resolver } : {}),
      ...(opts.allowAddress ? { allowAddress: opts.allowAddress } : {}),
    };
    return {
      ...base,
      async onHop(url) {
        if (robotsExempt.some((h) => hostMatches(url.hostname, h))) return;
        if (!(await robotsAllows(url.toString(), userAgent, base)))
          throw new FetchRefused('robots', `robots.txt of ${url.origin} disallows ${url}`);
      },
    };
  }

  async function doFetch(r: FetchRequest): Promise<FetchResult> {
    if (!r || typeof r.url !== 'string' || !Array.isArray(r.allowHosts) || !Array.isArray(r.accept))
      throw new HttpError(400, {
        code: 'bad_request',
        message: 'Not a fetch request.',
        permanent: true,
      });
    const policy = policyFor(r.allowHosts, r.robotsExemptHosts ?? []);
    const candidates = r.candidates?.length ? r.candidates : [r.url];
    let last: unknown = null;
    for (const [i, url] of candidates.entries()) {
      // Validators belong to the URL they were answered for (the latest snapshot's final URL).
      const conditional = !r.conditionalUrl || r.conditionalUrl === url;
      try {
        return await guardedFetch(url, {
          ...policy,
          contentTypes: r.accept,
          etag: conditional ? (r.etag ?? null) : null,
          lastModified: conditional ? (r.lastModified ?? null) : null,
        });
      } catch (e) {
        last = e;
        // arXiv: no HTML version yet → try the PDF.
        if (i < candidates.length - 1 && e instanceof FetchRefused && e.code === 'http_404')
          continue;
        break;
      }
    }
    if (last instanceof FetchRefused) throw refused(last);
    throw last;
  }

  async function doFeed(r: FeedRequest): Promise<FeedResult> {
    if (!r || typeof r.url !== 'string' || !Array.isArray(r.allowHosts))
      throw new HttpError(400, {
        code: 'bad_request',
        message: 'Not a feed request.',
        permanent: true,
      });
    const max = Math.max(1, Math.min(r.maxItems || 25, 200));
    // A changelog source is one page, re-fetched as a document: nothing to read here.
    if (r.kind === 'changelog')
      return {
        unchanged: false,
        items: [{ url: r.url, title: null, publishedAt: null, authors: [] }],
        etag: null,
        lastModified: null,
      };
    const api = r.kind === 'arxiv_query';
    let url = api ? arxivQueryUrl(r.url) : r.url;
    let apiHost = ARXIV_API_HOST;
    if (api && opts.arxivApiOrigin) {
      const u = new URL(url);
      const o = new URL(opts.arxivApiOrigin);
      url = `${o.origin}${u.pathname}${u.search}`;
      apiHost = o.hostname;
    }
    // The arXiv API is exempt from robots.txt (its terms govern API access: one call every 3 s);
    // every other feed honours robots.txt on every hop.
    const policy = policyFor(api ? [...r.allowHosts, apiHost] : r.allowHosts, api ? [apiHost] : []);
    let res: FetchResult;
    try {
      if (api) await waitSlot(apiHost, arxivInterval);
      res = await guardedFetch(url, {
        ...policy,
        contentTypes: FEED_CONTENT_TYPES,
        etag: r.etag ?? null,
        lastModified: r.lastModified ?? null,
      });
    } catch (e) {
      // A feed redirected off the allowlist: name the target, so the fix is plain.
      if (e instanceof FetchRefused)
        throw refused(
          e,
          e.redirectedTo
            ? `feed moved to ${e.redirectedTo} (host not on the allowlist)`
            : e.message,
        );
      throw e;
    }
    if (res.notModified) return { unchanged: true };
    const items = parseFeed(res.body.toString('utf8'), res.finalUrl)
      .slice(0, max)
      .map((it) => ({
        url: it.url,
        title: it.title,
        publishedAt: it.publishedAt ? it.publishedAt.toISOString() : null,
        authors: it.authors,
      }));
    return { unchanged: false, items, etag: res.etag, lastModified: res.lastModified };
  }

  async function doExtract(bytes: Uint8Array, h: Headers): Promise<ExtractResult> {
    const contentType = (h.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    const finalUrl = h.get(FINAL_URL_HEADER) ?? '';
    try {
      const out = await extractIsolated(bytes, contentType, finalUrl);
      if (!out)
        throw new HttpError(422, {
          code: 'extract_refused',
          message: `Extraction refused (unsupported): no extractor for ${contentType || 'this content type'}`,
          permanent: true,
        });
      return out;
    } catch (e) {
      if (e instanceof HttpError) throw e;
      const message =
        e instanceof ExtractRefused ? `Extraction refused (${e.code}): ${e.message}` : String(e);
      throw new HttpError(422, { code: 'extract_refused', message, permanent: true });
    }
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0]!;
    if (req.method === 'GET' && path === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      return;
    }
    if (req.method !== 'POST' || !['/fetch', '/extract', '/feed'].includes(path))
      throw new HttpError(404, { code: 'not_found', message: 'No such route.', permanent: true });
    const h = headersOf(req);
    const body = await readBody(req);
    if (!(await verifyRequest(opts.secret, 'POST', path, body, h)))
      throw new HttpError(401, {
        code: 'unauthorized',
        message: 'Bad signature.',
        permanent: true,
      });

    if (path === '/fetch') {
      const out = await doFetch(parseJson<FetchRequest>(body));
      if (out.notModified) {
        res.writeHead(304).end();
        return;
      }
      const meta: FetchedMeta = {
        finalUrl: out.finalUrl,
        contentType: out.contentType,
        etag: out.etag,
        lastModified: out.lastModified,
        sizeBytes: out.body.length,
        sha256: createHash('sha256').update(out.body).digest('hex'),
      };
      res
        .writeHead(200, {
          'content-type': 'application/octet-stream',
          [FETCH_META_HEADER]: JSON.stringify(meta),
        })
        .end(out.body);
      return;
    }
    const result =
      path === '/feed' ? await doFeed(parseJson<FeedRequest>(body)) : await doExtract(body, h);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      const err =
        e instanceof HttpError
          ? e
          : new HttpError(502, {
              code: 'upstream',
              message: e instanceof Error ? e.message : String(e),
              permanent: false,
            });
      if (!res.headersSent) res.writeHead(err.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(err.body));
    });
  });
}
