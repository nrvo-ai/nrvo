// Agent bearer tokens: personal access tokens (`alp_…`) and OAuth access / refresh tokens
// (`alo_…` / `alr_…`). Only SHA-256 hashes are stored, in the account object's `api_tokens`. An
// OAuth grant groups the access and refresh tokens issued to one client for one user; revoking it
// revokes all of them.

import { type Actor, type Db, newId, newSecret, sha256 } from '@nrvo/kernel';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { actorOf } from './auth.ts';
import type { HostCtx } from './config.ts';
import { ACCESS_TTL_SEC, REFRESH_TTL_SEC, refreshDecision } from './oauth-core.ts';
import { apiTokens, oauthClients, users } from './schema.ts';

export const PAT_PREFIX = 'alp';
export const ACCESS_PREFIX = 'alo';
export const REFRESH_PREFIX = 'alr';

const LAST_USED_THROTTLE_MS = 60_000;

/** The non-secret prefix shown in the UI to tell tokens apart. */
const displayPrefix = (token: string) => token.slice(0, 10);

/** Resolve `Authorization: Bearer <token>` to an MCP actor, or null when invalid/revoked/expired. */
export async function actorFromBearer(db: Db, token: string): Promise<Actor | null> {
  if (!token.startsWith(`${PAT_PREFIX}_`) && !token.startsWith(`${ACCESS_PREFIX}_`)) return null;
  const [row] = await db
    .select({ t: apiTokens, user: users, clientName: oauthClients.name })
    .from(apiTokens)
    .innerJoin(users, eq(users.id, apiTokens.userId))
    .leftJoin(oauthClients, eq(oauthClients.id, apiTokens.clientId))
    .where(
      and(
        eq(apiTokens.tokenHash, sha256(token)),
        inArray(apiTokens.kind, ['pat', 'oauth_access']),
        isNull(apiTokens.revokedAt),
      ),
    );
  if (!row) return null;
  const now = Date.now();
  if (row.t.expiresAt && row.t.expiresAt.getTime() <= now) return null;
  if (row.user.status === 'disabled') return null;
  if (!row.t.lastUsedAt || now - row.t.lastUsedAt.getTime() > LAST_USED_THROTTLE_MS) {
    await db
      .update(apiTokens)
      .set({ lastUsedAt: new Date(now) })
      .where(eq(apiTokens.id, row.t.id));
  }
  return actorOf(row.user, 'mcp', { clientName: row.clientName ?? row.t.name, tokenId: row.t.id });
}

export type ApiTokenRow = typeof apiTokens.$inferSelect;

/** Create a personal access token. The plaintext is returned once and never stored. */
export async function mintPat(
  db: Db,
  p: { userId: string; name: string; expiresInDays?: number },
): Promise<{ token: string; row: ApiTokenRow }> {
  const token = newSecret(PAT_PREFIX);
  const [row] = await db
    .insert(apiTokens)
    .values({
      id: newId('tok'),
      userId: p.userId,
      kind: 'pat',
      name: p.name,
      tokenHash: sha256(token),
      prefix: displayPrefix(token),
      expiresAt: p.expiresInDays ? new Date(Date.now() + p.expiresInDays * 86400_000) : null,
    })
    .returning();
  return { token, row: row! };
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: string;
  grantId: string;
}

/** Issue an access + refresh token pair for an OAuth grant (a new grant unless grantId is given). */
export async function issueGrantTokens(
  db: Db,
  p: { userId: string; clientId: string; clientName: string; scope: string; grantId?: string },
): Promise<TokenPair> {
  const grantId = p.grantId ?? newId('grt');
  const accessToken = newSecret(ACCESS_PREFIX);
  const refreshToken = newSecret(REFRESH_PREFIX);
  const now = Date.now();
  const base = {
    userId: p.userId,
    clientId: p.clientId,
    grantId,
    name: p.clientName,
    scope: p.scope,
  };
  await db.insert(apiTokens).values([
    {
      ...base,
      id: newId('tok'),
      kind: 'oauth_access',
      tokenHash: sha256(accessToken),
      prefix: displayPrefix(accessToken),
      expiresAt: new Date(now + ACCESS_TTL_SEC * 1000),
    },
    {
      ...base,
      id: newId('tok'),
      kind: 'oauth_refresh',
      tokenHash: sha256(refreshToken),
      prefix: displayPrefix(refreshToken),
      expiresAt: new Date(now + REFRESH_TTL_SEC * 1000),
    },
  ]);
  return { accessToken, refreshToken, expiresIn: ACCESS_TTL_SEC, scope: p.scope, grantId };
}

/** Revoke every live token of a grant. */
export async function revokeGrant(db: Db, grantId: string): Promise<number> {
  const rows = await db
    .update(apiTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiTokens.grantId, grantId), isNull(apiTokens.revokedAt)))
    .returning({ id: apiTokens.id });
  return rows.length;
}

export type RefreshResult = { ok: true; tokens: TokenPair } | { ok: false; description: string };

/**
 * Exchange a refresh token for a new pair (rotation). Reusing an already-rotated refresh token is
 * treated as theft and revokes the whole grant. One account-object transaction: no other request
 * of the object runs in between, so no row lock is needed.
 */
export async function rotateRefreshToken(
  h: HostCtx,
  refreshToken: string,
  clientId: string | undefined,
): Promise<RefreshResult> {
  if (!refreshToken.startsWith(`${REFRESH_PREFIX}_`))
    return { ok: false, description: 'Unknown refresh token.' };
  const { db } = h;
  return h.transaction(async (): Promise<RefreshResult> => {
    const [t] = await db
      .select()
      .from(apiTokens)
      .where(
        and(eq(apiTokens.tokenHash, sha256(refreshToken)), eq(apiTokens.kind, 'oauth_refresh')),
      );
    const [rest] = t
      ? await db
          .select({ user: users, clientName: oauthClients.name })
          .from(users)
          .leftJoin(oauthClients, eq(oauthClients.id, t.clientId ?? ''))
          .where(eq(users.id, t.userId))
      : [];
    const row = t && rest ? { t, ...rest } : undefined;
    const decision = refreshDecision(row?.t, clientId, new Date());
    if (decision === 'reject_and_revoke_grant' && row?.t.grantId) {
      await revokeGrant(db, row.t.grantId);
      return {
        ok: false,
        description: 'Refresh token was already used; the grant has been revoked.',
      };
    }
    if (decision !== 'rotate' || !row)
      return { ok: false, description: 'Refresh token is invalid or expired.' };
    if (row.user.status !== 'active')
      return { ok: false, description: 'The account is not active.' };
    await db
      .update(apiTokens)
      .set({ revokedAt: new Date(), lastUsedAt: new Date() })
      .where(eq(apiTokens.id, row.t.id));
    const tokens = await issueGrantTokens(db, {
      userId: row.t.userId,
      clientId: row.t.clientId!,
      clientName: row.clientName ?? row.t.name,
      scope: row.t.scope,
      grantId: row.t.grantId ?? undefined,
    });
    return { ok: true, tokens };
  });
}

/**
 * RFC 7009 revocation by token value. OAuth tokens revoke their whole grant; PATs revoke
 * themselves. Unknown tokens are ignored (the endpoint always answers 200).
 */
export async function revokeByValue(db: Db, token: string, clientId?: string): Promise<void> {
  const [row] = await db
    .select()
    .from(apiTokens)
    .where(eq(apiTokens.tokenHash, sha256(token)));
  if (!row || row.revokedAt) return;
  if (row.kind === 'pat') {
    await db.update(apiTokens).set({ revokedAt: new Date() }).where(eq(apiTokens.id, row.id));
    return;
  }
  if (clientId && row.clientId !== clientId) return;
  if (row.grantId) await revokeGrant(db, row.grantId);
  else await db.update(apiTokens).set({ revokedAt: new Date() }).where(eq(apiTokens.id, row.id));
}
