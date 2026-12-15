// A space as the ops return it (Postgres Study's `Space`) and as the account's index stores it
// (SpaceRecord: the row without its creator, dates as text).

import type { Space } from '@nrvo/study-server/contract';
import type { SpaceRecord, SpaceRow } from './schema/space.ts';

export function recordOf(s: SpaceRow): SpaceRecord {
  const { createdBy: _, createdAt, ...rest } = s;
  return { ...rest, createdAt: createdAt.toISOString() };
}

/** The ops' shape, in Postgres Study's field order. */
export function toSpace(s: SpaceRecord, access: Space['access']): Space {
  return {
    id: s.id,
    teamId: s.teamId,
    name: s.name,
    kind: s.kind,
    code: s.code,
    description: s.description,
    topicMap: s.topicMap,
    proposedSources: s.proposedSources,
    exportPluginName: s.exportPluginName,
    exportRepo: s.exportRepo,
    exportInstallationId: s.exportInstallationId,
    exportLicense: s.exportLicense,
    exportAuthor: s.exportAuthor,
    access,
    createdAt: s.createdAt,
  };
}

/** A space code from its name: the capital letters of its words, else its first letters. */
export function codeFrom(name: string): string {
  const words = name.toUpperCase().match(/[A-Z0-9]+/g) ?? [];
  const initials = words.map((w) => w[0]).join('');
  const code = (initials.length >= 2 ? initials : words.join('')).replace(/^[^A-Z]+/, '');
  return (code || 'SPACE').slice(0, 12);
}
