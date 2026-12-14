// Show- and team-wide transcript.find: which sources' turns are searched, and the per-source
// groups of the result with the titles the host gives them.

import type { ScopeCtx } from '@nrvo/kernel-pg';
import { inArray, type SQL, sql } from 'drizzle-orm';
import { transcriptsHost as host } from './config.ts';
import { transcriptTurns as ts } from './schema.ts';

/** Turns of these sources (show- or team-wide find); none matches nothing. */
export const inSources = (ids: string[]): SQL =>
  ids.length ? inArray(ts.sessionId, ids) : sql`false`;

/**
 * Per-session find groups with each session's title and show, most matches first, then by title
 * (byte order, as the database sorted them).
 */
export async function labelled<T extends { sessionId: string; total: number }>(
  ctx: ScopeCtx,
  rows: T[],
): Promise<(T & { title: string; show: string })[]> {
  const labels = await host().sourceLabels(
    ctx.db,
    rows.map((r) => r.sessionId),
  );
  return rows
    .flatMap((r) => {
      const l = labels.get(r.sessionId);
      return l ? [{ ...r, title: l.title, show: l.show }] : [];
    })
    .sort((a, b) => b.total - a.total || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0))
    .map(
      // Keys in the order the query used to return them.
      ({ sessionId, total, title, show, ...rest }) =>
        ({ sessionId, title, show, total, ...rest }) as T & { title: string; show: string },
    );
}
