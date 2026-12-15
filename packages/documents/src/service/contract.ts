// The wire contract of services/fetch: what Study's Workflows send and get back. Pure types and
// constants, shared by the service (Node) and the Worker; no imports.

/** A document fetch. `candidates` (arXiv: HTML, then PDF) are tried in order instead of `url`. */
export interface FetchRequest {
  url: string;
  candidates?: string[];
  /** Hosts every hop must match (allowlist `domain` entries and the document's own host). */
  allowHosts: string[];
  /** Hosts whose robots.txt is not consulted (arXiv's API, for instance). */
  robotsExemptHosts?: string[];
  /** Accepted content types, in preference order. */
  accept: string[];
  etag?: string | null;
  lastModified?: string | null;
  /** The URL the validators were answered for; other candidates are fetched unconditionally. */
  conditionalUrl?: string | null;
}

/** What a 200 from /fetch carries in its `x-fetch-meta` header (the body is the bytes). */
export interface FetchedMeta {
  finalUrl: string;
  contentType: string;
  etag: string | null;
  lastModified: string | null;
  sizeBytes: number;
  sha256: string;
}

export const FETCH_META_HEADER = 'x-fetch-meta';
/** /extract's header naming the URL the bytes came from (relative links resolve against it). */
export const FINAL_URL_HEADER = 'x-final-url';

export interface ExtractedSection {
  path: string;
  heading: string;
  trail: string[];
  level: number;
  start: number;
  end: number;
  page: number | null;
}

/** /extract's answer: the module's `Extracted`. */
export interface ExtractResult {
  title: string | null;
  text: string;
  sections: ExtractedSection[];
  licence: string | null;
  extractor: string;
}

export type FeedKind = 'rss' | 'atom' | 'arxiv_query' | 'changelog';

export interface FeedRequest {
  /** The feed URL, or for `arxiv_query` the query itself. */
  url: string;
  kind: FeedKind;
  allowHosts: string[];
  etag?: string | null;
  lastModified?: string | null;
  maxItems: number;
}

/** A feed item on the wire: `publishedAt` is an ISO string. */
export interface WireFeedItem {
  url: string;
  title: string | null;
  publishedAt: string | null;
  authors: string[];
}

export type FeedResult =
  | { unchanged: true }
  | { unchanged: false; items: WireFeedItem[]; etag: string | null; lastModified: string | null };

/** A refusal (422). `permanent` errors are not worth retrying. */
export interface ServiceError {
  code: string;
  message: string;
  permanent: boolean;
}
