// wiki.lint's narrowing inputs (countsOnly, only, pageIds, updatedSince): which item lists the
// result has, how each list's items name their pages, and the in-place narrowing. Pure.

import type { StudyLint, WikiLint } from './contract/index.ts';
import type { KnowledgeExtensions } from './hostTypes.ts';

/** How a list's items name their pages: one pageId, several (pages[].pageId), citing titles. */
export type LintItemPages = 'pageId' | 'pages' | 'citedBy' | 'pageless';

type ListKeys<T> = { [K in keyof T]-?: NonNullable<T[K]> extends unknown[] ? K : never }[keyof T];

/** Every item list of the core result (the compiler checks the list is complete). */
export const CORE_LINT_LISTS: Record<ListKeys<WikiLint>, LintItemPages> = {
  goneSessions: 'pageId',
  unresolved: 'pageId',
  orphans: 'pageId',
  badCitations: 'pageId',
  strayBrackets: 'pageId',
  proseSeconds: 'pageId',
  wideCitations: 'pageId',
  toolWords: 'pageId',
  tagWarnings: 'pageId',
  untaggableNames: 'pageId',
  nameClashes: 'pages',
  layout: 'pageId',
  unheardLinks: 'pageId',
};

/** Every item list of the study part. */
export const STUDY_LINT_LISTS: Record<ListKeys<StudyLint>, LintItemPages> = {
  docCitations: 'pageId',
  claims: 'pageId',
  skills: 'pageId',
  longQuotes: 'pageId',
  untranscribedCitations: 'pageId',
  docsWithoutSourcePage: 'citedBy',
};

/** The item lists of wiki.lint's result (core, then the study part's when extensions are on). */
export function lintListKeys(ext: KnowledgeExtensions | null): string[] {
  const core = Object.keys(CORE_LINT_LISTS);
  if (!ext) return core;
  return [
    ...core,
    ...Object.keys(STUDY_LINT_LISTS).filter((k) => k !== 'docsWithoutSourcePage' || ext.sourceKind),
  ];
}

/**
 * Narrow a wiki.lint result in place: countsOnly empties every item list ([]), `only` empties the
 * lists it does not name, keepPage keeps the items of those pages (an item with several pages —
 * nameClashes, docsWithoutSourcePage's citing pages — stays when any of them is kept; a
 * page-less list is kept whole). Counts are left as they are: always the whole wiki's.
 */
export function narrowLint(
  result: WikiLint,
  o: {
    countsOnly: boolean;
    only: Set<string> | null;
    keepPage: ((id: string) => boolean) | null;
    /** Page title → id, for citedBy. */
    titles: Map<string, string>;
  },
): void {
  const keepItem = (shape: LintItemPages, item: Record<string, unknown>): boolean => {
    const keep = o.keepPage;
    if (!keep) return true;
    if (shape === 'pageId') return keep(item.pageId as string);
    if (shape === 'pages') return (item.pages as { pageId: string }[]).some((p) => keep(p.pageId));
    if (shape === 'citedBy')
      return (item.citedBy as string[]).some((t) => {
        const id = o.titles.get(t);
        return id !== undefined && keep(id);
      });
    return true;
  };
  const narrow = (part: Record<string, unknown>, shapes: Record<string, LintItemPages>) => {
    for (const [key, shape] of Object.entries(shapes)) {
      const value = part[key];
      if (!Array.isArray(value)) continue;
      part[key] =
        o.countsOnly || (o.only && !o.only.has(key))
          ? []
          : value.filter((item) => keepItem(shape, item as Record<string, unknown>));
    }
  };
  narrow(result as unknown as Record<string, unknown>, CORE_LINT_LISTS);
  if (result.study) narrow(result.study as unknown as Record<string, unknown>, STUDY_LINT_LISTS);
}
