// Typed client for Study's ops: POST /api/rpc/<op> → { ok, data } | { ok: false, error }, the
// query key factory (qk) and the TanStack Query hooks the screens use. Writes invalidate only the
// entities they change.

import type { StudyOpName, StudyOpOutputs, studyOpInputs } from '@nrvo/study-server/contract';
import {
  QueryClient,
  type QueryKey,
  type UseQueryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type { z } from 'zod';

export type OpInput<N extends StudyOpName> = z.input<(typeof studyOpInputs)[N]>;
export type OpOutput<N extends StudyOpName> = N extends keyof StudyOpOutputs
  ? StudyOpOutputs[N]
  : unknown;

export class RpcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export async function rpc<N extends StudyOpName>(op: N, input: OpInput<N>): Promise<OpOutput<N>> {
  let res: Response;
  try {
    res = await fetch(`/api/rpc/${op}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(input),
    });
  } catch {
    throw new RpcError('network', 'The server could not be reached.');
  }
  const body = (await res.json().catch(() => null)) as
    | { ok: true; data: OpOutput<N> }
    | { ok: false; error: { code: string; message: string } }
    | null;
  if (!body) throw new RpcError('network', `Unexpected response (${res.status}).`);
  if (!body.ok) throw new RpcError(body.error.code, body.error.message);
  return body.data;
}

export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Not found or no access: retrying can't help. */
export const isMissing = (e: unknown) =>
  e instanceof RpcError && ['not_found', 'forbidden', 'unauthenticated'].includes(e.code);

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      retry: (n, e) => !isMissing(e) && n < 2,
    },
  },
});

/** Query keys, by entity: a write invalidates the prefixes of what it changed. */
export const qk = {
  capabilities: ['capabilities'] as const,
  me: ['me'] as const,
  spaces: ['spaces'] as const,
  space: (spaceId: string) => ['space', spaceId] as const,
  /** A wiki's whole page list (every page, paged in): one entry per space or team. */
  wikiList: (scope: string) => ['wiki', scope] as const,
  wikiPage: (pageId: string) => ['wiki-page', pageId] as const,
  wikiRevisions: (pageId: string) => ['wiki-revisions', pageId] as const,
  lint: (spaceId: string) => ['wiki-lint', spaceId] as const,
  uncoveredCommunities: (spaceId: string) => ['wiki-communities', spaceId, 'uncovered'] as const,
  changes: (spaceId: string) => ['changes', spaceId] as const,
  sources: (spaceId: string) => ['sources', spaceId] as const,
  documentsAll: (spaceId: string) => ['documents', spaceId] as const,
  documents: (spaceId: string, status: string) => ['documents', spaceId, status] as const,
  /** Every read of one document (the reader keys pages by their first section). */
  document: (documentId: string) => ['document', documentId] as const,
  jobs: (spaceId: string, kinds: string) => ['jobs', spaceId, kinds] as const,
  jobsAll: (spaceId: string) => ['jobs', spaceId] as const,
  exportCheckAll: (spaceId: string) => ['export-check', spaceId] as const,
  exportCheck: (spaceId: string, version: string, exclude: readonly string[]) =>
    ['export-check', spaceId, version, exclude] as const,
  tokens: ['tokens'] as const,
  recordings: (spaceId: string) => ['recordings', spaceId] as const,
  recording: (recordingId: string) => ['recording', recordingId] as const,
  transcript: (recordingId: string) => ['transcript', recordingId] as const,
  playback: (recordingId: string) => ['playback', recordingId] as const,
};

/** A read op as a query under `key`. `input` null: not yet (disabled). */
export function useOp<N extends StudyOpName>(
  key: QueryKey,
  op: N,
  input: OpInput<N> | null,
  opts: Partial<UseQueryOptions<OpOutput<N>>> = {},
) {
  return useQuery<OpOutput<N>>({
    queryKey: key,
    queryFn: () => rpc(op, input as OpInput<N>),
    enabled: input !== null,
    ...opts,
  });
}

/** A write op; on success it invalidates the keys `invalidates` names (prefix match). */
export function useWrite<N extends StudyOpName>(
  op: N,
  invalidates: (input: OpInput<N>, output: OpOutput<N>) => QueryKey[],
) {
  const qc = useQueryClient();
  return useMutation<OpOutput<N>, Error, OpInput<N>>({
    mutationFn: (input) => rpc(op, input),
    onSuccess: (output, input) =>
      Promise.all(invalidates(input, output).map((queryKey) => qc.invalidateQueries({ queryKey }))),
  });
}

type WikiListItem = OpOutput<'wiki.list'>['pages'][number];

/**
 * Every page of a space's wiki (or a team's, `{ teamId }`), 200 at a time, with each page's
 * summary (its first paragraph, at most 400 characters) for the index and the topic cards.
 */
async function listAllPages(
  scope: { showId: string } | { teamId: string },
  filter: { linksTo?: string } = {},
) {
  const pages: WikiListItem[] = [];
  for (let offset: number | null = 0; offset !== null; ) {
    const r: OpOutput<'wiki.list'> = await rpc('wiki.list', {
      ...scope,
      ...filter,
      include: 'summary',
      limit: 200,
      offset,
    });
    pages.push(...r.pages);
    offset = r.nextOffset;
  }
  return pages;
}

/** A space's wiki pages: the one cached list the home, wiki, resolver and skills screens share. */
export const useWikiPages = (spaceId: string, enabled = true) =>
  useQuery({
    queryKey: qk.wikiList(spaceId),
    queryFn: () => listAllPages({ showId: spaceId }),
    enabled,
  });

/** Every page that links to `pageId` (a topic's pages), all of them, paged like the index. */
export const useLinkedPages = (spaceId: string, pageId: string | null) =>
  useQuery({
    queryKey: [...qk.wikiList(spaceId), 'links-to', pageId ?? ''],
    queryFn: () => listAllPages({ showId: spaceId }, { linksTo: pageId! }),
    enabled: pageId !== null,
  });

/**
 * Badge queries (the sidebar and overview mount them on every space screen): lint reads the
 * whole wiki, so they refresh after a minute or when a write invalidates them, not on every
 * focus. Screens that show the full results (skills) keep the default freshness.
 */
const BADGE = { staleTime: 60_000, refetchOnWindowFocus: false } as const;

/** The space's wiki checks (`study.skills` holds each skill page's gates and approval). */
export const useLint = (spaceId: string, enabled = true) =>
  useOp(qk.lint(spaceId), 'wiki.lint', { showId: spaceId }, { ...BADGE, enabled });

/** How many documents wait for a decision (one row fetched; `total` is the count). */
export const useProposedCount = (spaceId: string, enabled = true) =>
  useOp(
    [...qk.documents(spaceId, 'proposed'), 'count'],
    'documents.list',
    { spaceId, status: 'proposed', limit: 1 },
    { ...BADGE, enabled },
  );

/** The team wiki's pages (the layer `[[links]]` fall back to). */
export const useTeamWikiPages = (teamId: string) =>
  useQuery({
    queryKey: qk.wikiList(`team:${teamId}`),
    queryFn: () => listAllPages({ teamId }),
  });

/** The areas of Study a server may not run yet (Study on Workers ports them one by one). */
export type PortedArea = 'documents' | 'wiki' | 'recordings' | 'exports';

export interface Capabilities {
  googleAuth: boolean;
  devLogin: boolean;
  storage: boolean;
  github: boolean;
  publicUrl: string;
  /** An area that is false is not on this server: its screens, links and queries are hidden. */
  ported?: Partial<Record<PortedArea, boolean>>;
}

export function useCapabilities() {
  return useQuery<Capabilities>({
    queryKey: qk.capabilities,
    queryFn: async () =>
      ((await (await fetch('/api/capabilities')).json()) as { data: Capabilities }).data,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/**
 * Whether this server runs an area (documents, wiki, recordings, exports). A server that sends
 * no `ported` runs them all; until the capabilities load (the sign-in gate loads them first),
 * nothing is.
 */
export function usePorted(): (area: PortedArea) => boolean {
  const caps = useCapabilities();
  return (area) => (caps.data ? caps.data.ported?.[area] !== false : false);
}
