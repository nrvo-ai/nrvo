// Typed client for Factory's ops: POST /api/rpc/<op> → { ok, data } | { ok: false, error }, the
// query key factory (qk) and the TanStack Query hooks the screens use. Writes invalidate only the
// entities they change.

import type {
  FactoryOpName,
  FactoryOpOutputs,
  factoryOpInputs,
} from '@nrvo/factory-server/contract';
import {
  QueryClient,
  type QueryKey,
  type UseQueryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type { z } from 'zod';

export type OpInput<N extends FactoryOpName> = z.input<(typeof factoryOpInputs)[N]>;
export type OpOutput<N extends FactoryOpName> = FactoryOpOutputs[N];

export class RpcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export async function rpc<N extends FactoryOpName>(op: N, input: OpInput<N>): Promise<OpOutput<N>> {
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
  teams: ['teams'] as const,
  team: (teamId: string) => ['team', teamId] as const,
  cards: (teamId: string) => ['cards', teamId] as const,
  messages: (teamId: string) => ['messages', teamId] as const,
  orchestrator: (teamId: string) => ['orchestrator', teamId] as const,
  installations: (teamId: string) => ['installations', teamId] as const,
  repos: (teamId: string) => ['repos', teamId] as const,
  repoProtection: (teamId: string) => ['repoProtection', teamId] as const,
  tokens: ['tokens'] as const,
};

/**
 * Factory has no socket in the browser (like Study): the board, the hold queue and the
 * orchestrator's status poll every few seconds so agents' moves and new messages show up.
 */
export const LIVE = { refetchInterval: 5_000, staleTime: 0 } as const;

/** A read op as a query under `key`. `input` null: not yet (disabled). */
export function useOp<N extends FactoryOpName>(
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
export function useWrite<N extends FactoryOpName>(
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

export interface Capabilities {
  googleAuth: boolean;
  devLogin: boolean;
  github: boolean;
  appSlug: string | null;
  publicUrl: string;
}

export function useCapabilities() {
  return useQuery<Capabilities>({
    queryKey: qk.capabilities,
    queryFn: async () =>
      ((await (await fetch('/api/capabilities')).json()) as { data: Capabilities }).data,
    staleTime: Number.POSITIVE_INFINITY,
  });
}
