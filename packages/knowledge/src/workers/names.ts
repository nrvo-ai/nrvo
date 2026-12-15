// How a [[link]] finds its page across a team, without a database (as ../wiki.ts wikiNames and
// teamShowNames on Postgres). A space page's links resolve to its own pages first, then the team
// wiki's, then to a name exactly one other space of the team uses. A team page's links resolve to
// team pages, then to a name exactly one space uses. A name two spaces use is ambiguous and
// resolves for nobody outside those spaces. In Study every team member reads every space of the
// team, so no reader filter applies.

import { normTitle } from '../contract/index.ts';
import { withoutFragment } from '../contract/study.ts';

export interface NamedPage {
  id: string;
  title: string;
  aliases: string[];
}

/** Normalised title or alias → page id over these pages (titles win over aliases). */
export function namesOf(pages: readonly NamedPage[]): Map<string, string> {
  const byName = new Map<string, string>();
  for (const p of pages) byName.set(normTitle(p.title), p.id);
  for (const p of pages)
    for (const a of p.aliases) if (!byName.has(normTitle(a))) byName.set(normTitle(a), p.id);
  return byName;
}

/** The names exactly one space uses (per space: titles win over aliases) → that page's id. */
export function uniqueAcross(
  bySpace: ReadonlyMap<string, readonly NamedPage[]>,
): Map<string, string> {
  const found = new Map<string, string | null>();
  for (const pages of bySpace.values())
    for (const [n, id] of namesOf(pages)) found.set(n, found.has(n) ? null : id);
  return new Map([...found].filter((e): e is [string, string] => e[1] !== null));
}

/**
 * Every name a link on a page of one layer can use → the page it reaches. `own`: the layer's own
 * pages; `team`: the team wiki's (unused for a team page); `across`: uniqueAcross over the other
 * spaces (a space's own pages left out).
 */
export function layerNames(l: {
  own: ReadonlyMap<string, string>;
  team: ReadonlyMap<string, string>;
  across: ReadonlyMap<string, string>;
  isTeam: boolean;
}): Map<string, string> {
  if (l.isTeam) return new Map([...l.across, ...l.own]);
  return new Map([...l.across, ...l.team, ...l.own]);
}

/** The normalised target a link resolves by: with Study's extensions, `Page#claim-3` → `page`. */
export function linkNormOf(target: string, studyExtensions: boolean): string {
  return normTitle(studyExtensions ? withoutFragment(target) : target);
}
