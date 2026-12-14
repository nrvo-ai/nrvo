// Personal access tokens, as ops every app shares: list, create (the secret is shown once) and
// revoke. They run in the account object, which holds api_tokens. Web-only: an agent never
// mints or revokes tokens. The app supplies the descriptions (its agent documentation) and adds
// `tokenOpInputs` to the inputs it gives `useOpInputs`.

import { type Ctx, defineOp, notFound, type Surface } from '@nrvo/kernel';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { apiTokens } from './schema.ts';
import { mintPat } from './tokens.ts';

export const tokenOpInputs = {
  'tokens.list': z.object({}),
  'tokens.create': z.object({ name: z.string().trim().min(1).max(80) }),
  'tokens.revoke': z.object({ tokenId: z.string().min(1).max(64) }),
};

export interface TokenInfo {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** The host knows no app's Register types: it defines its ops with plain inputs and outputs. */
const define = (def: {
  name: string;
  description: string;
  kind: 'read' | 'write';
  surfaces: Surface[];
  run(ctx: Ctx, input: unknown): Promise<unknown>;
}) => defineOp(def as never);

/** Define tokens.list, tokens.create and tokens.revoke with the app's descriptions. */
export function registerTokenOps(descriptions: {
  list: string;
  create: string;
  revoke: string;
}): void {
  define({
    name: 'tokens.list',
    description: descriptions.list,
    kind: 'read',
    surfaces: ['web'],
    async run(ctx): Promise<TokenInfo[]> {
      const rows = await ctx.db
        .select()
        .from(apiTokens)
        .where(
          and(
            eq(apiTokens.userId, ctx.actor.user.id),
            eq(apiTokens.kind, 'pat'),
            isNull(apiTokens.revokedAt),
          ),
        )
        .orderBy(apiTokens.createdAt);
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        createdAt: r.createdAt.toISOString(),
        lastUsedAt: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
      }));
    },
  });

  define({
    name: 'tokens.create',
    description: descriptions.create,
    kind: 'write',
    surfaces: ['web'],
    async run(ctx, input): Promise<{ token: string; tokenInfo: TokenInfo }> {
      const { name } = input as z.output<(typeof tokenOpInputs)['tokens.create']>;
      const { token, row } = await mintPat(ctx.db, { userId: ctx.actor.user.id, name });
      return {
        token,
        tokenInfo: {
          id: row.id,
          name: row.name,
          createdAt: row.createdAt.toISOString(),
          lastUsedAt: null,
        },
      };
    },
  });

  define({
    name: 'tokens.revoke',
    description: descriptions.revoke,
    kind: 'write',
    surfaces: ['web'],
    async run(ctx, input): Promise<{ revoked: true }> {
      const { tokenId } = input as z.output<(typeof tokenOpInputs)['tokens.revoke']>;
      const rows = await ctx.db
        .update(apiTokens)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(apiTokens.id, tokenId),
            eq(apiTokens.userId, ctx.actor.user.id),
            isNull(apiTokens.revokedAt),
          ),
        )
        .returning({ id: apiTokens.id });
      if (!rows.length) throw notFound('Token');
      return { revoked: true as const };
    },
  });
}
