// Scopes: what data belongs to and what access is checked against. The kernel knows no nouns;
// each variant registers its scope kinds (AutoLogger: team, show, session; a Student variant:
// team, course, lecture) with how to find one and what an actor may do there. Modules authorize
// with `requireScope`; missing access answers not_found so other teams' ids are not confirmed.

import { db } from './db.ts';
import { forbidden, notFound } from './errors.ts';
import type { Actor, Ctx } from './op.ts';
import type { Tx } from './register.ts';

export type AccessLevel = 'read' | 'write' | 'manage';

export interface Scope {
  kind: string;
  id: string;
}

/** What a scope resolves to: its team, its parent scope, and the variant's row for it. */
export interface ScopeInfo<Row = unknown> {
  teamId: string;
  parent: Scope | null;
  row: Row;
}

/** The part of an op context scope checks use: who asks, inside which transaction. */
export type ScopeCtx = Pick<Ctx, 'actor' | 'db'>;

export interface ScopeKind<Row = unknown> {
  /** Shown in not_found messages ("Show not found."). */
  label: string;
  /** The scope, or null when it does not exist. */
  resolve(ctx: ScopeCtx, id: string): Promise<ScopeInfo<Row> | null>;
  /** The actor's access to an existing scope, or null for none. */
  access(ctx: ScopeCtx, info: ScopeInfo<Row>): Promise<AccessLevel | null>;
  /** The forbidden message when access is below `need` (default: a generic one). */
  denied?(need: AccessLevel): string;
}

const RANK: Record<AccessLevel, number> = { read: 1, write: 2, manage: 3 };

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous registry
const kinds = new Map<string, ScopeKind<any>>();

export function registerScopeKind<Row>(kind: string, def: ScopeKind<Row>): void {
  if (kinds.has(kind)) throw new Error(`duplicate scope kind ${kind}`);
  kinds.set(kind, def);
}

function kindOf(kind: string): ScopeKind {
  const def = kinds.get(kind);
  if (!def) throw new Error(`unknown scope kind ${kind}`);
  return def;
}

export const atLeast = (have: AccessLevel, need: AccessLevel): boolean => RANK[have] >= RANK[need];

/** Resolve a scope (no access check). */
export function resolveScope(ctx: ScopeCtx, scope: Scope): Promise<ScopeInfo | null> {
  return kindOf(scope.kind).resolve(ctx, scope.id);
}

/** The actor's access to a scope, or null when it does not exist or they have none. */
export async function scopeAccess(ctx: ScopeCtx, scope: Scope): Promise<AccessLevel | null> {
  const def = kindOf(scope.kind);
  const info = await def.resolve(ctx, scope.id);
  return info ? def.access(ctx, info) : null;
}

/**
 * Require `need` on a scope: not_found when it does not exist or the actor cannot read it,
 * forbidden when they can read but not do this.
 */
export async function requireScope<Row = unknown>(
  ctx: ScopeCtx,
  scope: Scope,
  need: AccessLevel,
): Promise<{ info: ScopeInfo<Row>; access: AccessLevel }> {
  const def = kindOf(scope.kind) as ScopeKind<Row>;
  const info = await def.resolve(ctx, scope.id);
  if (!info) throw notFound(def.label);
  const access = await def.access(ctx, info);
  if (!access) throw notFound(def.label);
  if (!atLeast(access, need))
    throw forbidden(def.denied?.(need) ?? 'You do not have access to do this.');
  return { info, access };
}

/** requireScope outside an op (socket handshakes): true when the actor can read the scope. */
export async function canReadScope(actor: Actor, scope: Scope): Promise<boolean> {
  return db.transaction(async (tx: Tx) =>
    scopeAccess({ actor, db: tx }, scope).then(
      (a) => a !== null,
      () => false,
    ),
  );
}
