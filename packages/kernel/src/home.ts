// Scoped ids: an id that names its home object, so the router can send an op on it to the right
// Durable Object without a lookup: `card_team.team_abc.7k2m9q4x1c0zab`.
// (`opHome`, the home of an op for raw input, lives with the ops registry in op.ts.)

import { randomPart } from './ids.ts';
import type { ObjectRef } from './op.ts';

const bad = (what: string, v: string) =>
  new Error(`A scoped id's ${what} may not be empty or contain "."; got ${JSON.stringify(v)}.`);

/** `${prefix}_${home.kind}.${home.id}.${random14}`. Kinds and ids never contain `.`. */
export function newScopedId(prefix: string, home: ObjectRef): string {
  if (!prefix || prefix.includes('.')) throw bad('prefix', prefix);
  if (!home.kind || home.kind.includes('.')) throw bad('kind', home.kind);
  if (!home.id || home.id.includes('.')) throw bad('id', home.id);
  return `${prefix}_${home.kind}.${home.id}.${randomPart(14)}`;
}

/**
 * The home a scoped id names: the prefix ends at the first `_`, and the rest is exactly three
 * non-empty `.`-separated parts (kind, id, random). Anything else (an unscoped id) is null.
 */
export function homeOfId(id: string): ObjectRef | null {
  const at = id.indexOf('_');
  if (at < 1) return null;
  const parts = id.slice(at + 1).split('.');
  if (parts.length !== 3 || parts.some((p) => !p)) return null;
  return { kind: parts[0]!, id: parts[1]! };
}
