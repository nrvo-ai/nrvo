// URL handling: normalizing a document's URL (one row per page), matching hosts and URLs against
// the allowlist's `domain` entries, and arXiv's URL shapes.

import { badRequest } from '@nrvo/kernel/errors';

const TRACKING = /^(utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid|ref|ref_src)$/i;

/** One canonical spelling of a document URL: http(s), no fragment, no tracking parameters. */
export function normalizeUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw badRequest(`Not a URL: ${raw}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw badRequest('Only http(s) URLs can be added.');
  if (url.username || url.password) throw badRequest('URLs with credentials are refused.');
  url.hash = '';
  url.hostname = url.hostname.toLowerCase();
  for (const key of [...url.searchParams.keys()])
    if (TRACKING.test(key)) url.searchParams.delete(key);
  if (url.pathname !== '/' && url.pathname.endsWith('/')) url.pathname = url.pathname.slice(0, -1);
  return url.toString();
}

/** A domain as stored in the allowlist: lowercase, no scheme, path, port or leading "www.". */
export function normalizeDomain(raw: string): string {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/[/:?#].*$/, '')
    .replace(/^www\./, '')
    .replace(/\.$/, '');
  if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(s))
    throw badRequest(`Not a domain name: ${raw}`);
  return s;
}

/** True when `host` is `domain` or one of its subdomains. */
export function hostMatches(host: string, domain: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return h === domain || h.endsWith(`.${domain}`);
}

// ── `domain` allowlist entries ──────────────────────────────────────────
//
// A `domain` entry's value is one of
//   example.com             the domain (pages there and, for fetching, on its subdomains)
//   *.example.com           the domain and every subdomain, explicitly
//   github.com/anthropics   pages under that path on exactly that host (www. too) and port (the
//                           default unless the entry names one: host:8443/path); the path
//                           compares case-sensitively at segment boundaries, and a URL whose path
//                           holds an encoded slash or backslash (%2F, %5C) never matches
// Fetching treats the first two alike (the host and its subdomains); a path entry opens only its
// own path's pages. What an agent's proposal may auto-approve is the variant's approval policy
// (entryScope tells it how a URL matched).

/** A `domain` entry split: its domain (no `*.`), whether it is a `*.` wildcard, and its path. */
export interface DomainEntry {
  domain: string;
  wildcard: boolean;
  /** `/anthropics` (as written, no trailing slash) for a path entry; null otherwise. */
  path: string | null;
  /** A path entry's non-default port ('' for the default); always '' otherwise. */
  port: string;
}

const PATH_SEGMENT = /^[A-Za-z0-9._~%@!$&'()*+,;=:-]+$/;
const ENCODED_SEPARATOR = /%2f|%5c/i;

/**
 * A `domain` entry as stored: `example.com`, `*.example.com` or `example.com/some/path` — a
 * lower-case domain (the path keeps its case), no scheme, query, fragment, `www.` or trailing
 * slash. A plain or `*.` entry drops a port (any port of an allowed host may be fetched); a path
 * entry keeps a port other than 80/443 (`host:8443/path`) and then matches only that port.
 * Throws bad_request.
 */
export function normalizeDomainEntry(raw: string): string {
  let s = raw.trim().replace(/^[a-z]+:\/\//i, '');
  const wildcard = s.startsWith('*.');
  if (wildcard) s = s.slice(2);
  s = s.replace(/[?#].*$/, '');
  const slash = s.indexOf('/');
  const hostPart = slash < 0 ? s : s.slice(0, slash);
  const domain = normalizeDomain(hostPart);
  const segments = (slash < 0 ? '' : s.slice(slash)).split('/').filter(Boolean);
  if (!segments.length) return wildcard ? `*.${domain}` : domain;
  if (wildcard) throw badRequest(`A *. entry names a whole domain, not a path: ${raw}`);
  const portMatch = /:(\d*)$/.exec(hostPart);
  if (portMatch && !/^\d{1,5}$/.test(portMatch[1]!)) throw badRequest(`Not a port: ${raw}`);
  const port =
    portMatch && portMatch[1] !== '80' && portMatch[1] !== '443' ? `:${portMatch[1]}` : '';
  if (
    segments.some(
      (p) => !PATH_SEGMENT.test(p) || p === '.' || p === '..' || ENCODED_SEPARATOR.test(p),
    )
  )
    throw badRequest(`Not a URL path: ${raw}`);
  return `${domain}${port}/${segments.join('/')}`;
}

/** Split a stored `domain` entry (normalizeDomainEntry's output). */
export function parseDomainEntry(value: string): DomainEntry {
  const wildcard = value.startsWith('*.');
  const s = wildcard ? value.slice(2) : value;
  const slash = s.indexOf('/');
  if (slash < 0) return { domain: s, wildcard, path: null, port: '' };
  const [domain, port = ''] = s.slice(0, slash).split(':');
  return { domain: domain!, wildcard: false, path: s.slice(slash), port };
}

/**
 * How a URL falls under a `domain` entry: `path` (under a path entry's path, on its host or
 * www.), `domain` (on the entry's own host or www. — or any subdomain of a `*.` entry), `subdomain`
 * (on a subdomain of a plain entry) or null (not under it).
 */
export function entryScope(url: string, value: string): 'path' | 'domain' | 'subdomain' | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const e = parseDomainEntry(value);
  const own = host === e.domain || host === `www.${e.domain}`;
  if (e.path) {
    // Its own port only; an encoded / or \ could smuggle another path past the prefix.
    if (!own || u.port !== e.port || ENCODED_SEPARATOR.test(u.pathname)) return null;
    const p = u.pathname;
    return p === e.path || p.startsWith(`${e.path}/`) ? 'path' : null;
  }
  if (own) return 'domain';
  if (!hostMatches(host, e.domain)) return null;
  return e.wildcard ? 'domain' : 'subdomain';
}

/** True when a URL is under a `domain` entry (any scope). */
export const entryMatches = (url: string, value: string): boolean => !!entryScope(url, value);

export const hostOf = (url: string): string => new URL(url).hostname.toLowerCase();

const ARXIV_ID =
  /^\/(?:abs|pdf|html)\/([a-z-]+(?:\.[A-Z]{2})?\/\d{7}|\d{4}\.\d{4,5})(v\d+)?(?:\.pdf)?\/?$/;

/** The arXiv id (with version, if given) of an arxiv.org abs/pdf/html URL; null otherwise. */
export function arxivId(url: string): string | null {
  const u = new URL(url);
  if (!hostMatches(u.hostname, 'arxiv.org')) return null;
  const m = ARXIV_ID.exec(u.pathname);
  return m ? `${m[1]}${m[2] ?? ''}` : null;
}

/** What to fetch for an arXiv paper, best first: its HTML version, then the PDF. */
export const arxivCandidates = (id: string): string[] => [
  `https://arxiv.org/html/${id}`,
  `https://arxiv.org/pdf/${id}`,
];

/** The arXiv API query URL of a search (`arxiv_query` sources), newest first. */
export const arxivQueryUrl = (query: string, max = 25): string =>
  `https://export.arxiv.org/api/query?${new URLSearchParams({
    search_query: query,
    sortBy: 'submittedDate',
    sortOrder: 'descending',
    max_results: String(max),
  })}`;
