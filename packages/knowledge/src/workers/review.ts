// What a save checks and reports about a body (the Postgres module's ops/wiki.ts helpers):
// episode refs resolved, citation ends clamped and labels relabelled on the way in; citation
// counts, bad citations and the page's review items on the way out. Sources (their audio ends,
// short refs and words) come from the host's optional source functions; without them every
// source citation is an unknown source.

import { badRequest, type Ctx, type ScopeCtx } from '@nrvo/kernel';
import { inArray } from 'drizzle-orm';
import {
  claimTargets,
  doubleBracketCitations,
  layoutIssues,
  normTitle,
  proseSeconds,
  setCitationEnds,
  tagWarnings,
  themeKeyClaimsIssue,
  toolWords,
  type WikiCitation,
  type WikiKind,
  type WikiLint,
  type WikiSavedCitations,
  type WikiSavedReview,
  wideCitations,
  wikiBlocks,
  wikiCitationSpans,
  wikiCitations,
} from '../contract/index.ts';
import {
  CLAMP_PAST_END_SEC,
  citationProblem,
  EPISODE_REF,
  HEARD_OPEN_SEC,
  HEARD_PAD_SEC,
  nameWords,
  UNHEARD_LIST_MAX,
  UNHEARD_MAX_CHECKS,
} from '../wikiText.ts';
import { knowledgeWorkerConfig, knowledgeWorkerExtensions, knowledgeWorkerHost } from './config.ts';
import { wikiPages as pages } from './schema.ts';
import { docCitationProblems } from './study.ts';
import type { Layer, PageRow } from './wiki.ts';

/**
 * Audio end of the given sources a page of this layer may cite: null for a source without
 * measured audio; other ids are absent (unknown sources).
 */
export async function sourceEnds(
  ctx: ScopeCtx,
  layer: Layer,
  ids: string[],
): Promise<Map<string, number | null>> {
  const host = knowledgeWorkerHost();
  if (!ids.length || !host.sourceEnds) return new Map();
  return host.sourceEnds(ctx, layer.teamId, ids);
}

/** `CODE-EPISODE` → source id over the team's readable sources (none without the host's). */
export function episodeRefIds(ctx: ScopeCtx, teamId: string): Promise<Map<string, string | null>> {
  const host = knowledgeWorkerHost();
  return host.sourceRefs ? host.sourceRefs(ctx, teamId) : Promise.resolve(new Map());
}

/**
 * The body with short citations that name a source by space code and episode
 * (`[label](@HH-28:3173-3228)`) rewritten to its source id, when exactly one source of the team
 * has that code and episode; other refs are left as written (and reported as unknown_session).
 */
export async function resolveEpisodeRefs(
  ctx: ScopeCtx,
  layer: Layer,
  bodyMd: string,
  pageSessionId: string | null,
): Promise<{ bodyMd: string; refs: NonNullable<WikiSavedCitations['episodeRefs']> }> {
  const spans = wikiCitationSpans(bodyMd, pageSessionId).filter((c) =>
    EPISODE_REF.test(c.sessionId),
  );
  if (!spans.length) return { bodyMd, refs: [] };
  const byRef = await episodeRefIds(ctx, layer.teamId);
  const resolved = new Map<string, string>();
  let out = bodyMd;
  for (const c of [...spans].reverse()) {
    const [, code, ep] = EPISODE_REF.exec(c.sessionId)!;
    const id = byRef.get(`${code!.toUpperCase()}-${Number(ep)}`);
    if (!id) continue;
    resolved.set(c.sessionId, id);
    // The ref is the link target, after any label text that might repeat it.
    const span = out.slice(c.start, c.end);
    const at = span.lastIndexOf(`@${c.sessionId}:`);
    const written = `${span.slice(0, at)}@${id}:${span.slice(at + c.sessionId.length + 2)}`;
    out = out.slice(0, c.start) + written + out.slice(c.end);
  }
  return {
    bodyMd: out,
    refs: [...resolved].reverse().map(([ref, sessionId]) => ({ ref, sessionId })),
  };
}

/** wiki.patch: for a `find` naming sources by episode ref, a hint with the stored form. */
export async function storedRefHint(ctx: ScopeCtx, teamId: string, find: string): Promise<string> {
  const refs = [...find.matchAll(/@([A-Za-z0-9]{1,16}-[0-9]{1,6}):/g)].map((m) => m[1]!);
  if (!refs.length) return '';
  const byRef = await episodeRefIds(ctx, teamId);
  const stored = refs
    .map((r) => [r, byRef.get(r.replace(/-0*(\d)/, '-$1').toUpperCase())] as const)
    .filter((x): x is readonly [string, string] => Boolean(x[1]));
  return stored.length
    ? ` Episode refs are stored as session ids: write ${stored.map(([r, id]) => `@${id}: for @${r}:`).join(', ')}.`
    : ' Episode refs (@CODE-EP:) are stored as @<sessionId>: — use the stored form.';
}

/**
 * A body about to be saved with every citation `to` that overshoots its source's audio end by at
 * most CLAMP_PAST_END_SEC set to that end (rounded down to 0.1 s), and the citations so changed.
 */
export async function clampCitationEnds(
  ctx: ScopeCtx,
  layer: Layer,
  bodyMd: string,
  pageSessionId: string | null,
): Promise<{
  bodyMd: string;
  clamped: WikiSavedCitations['clampedCitations'];
  episodeRefs: NonNullable<WikiSavedCitations['episodeRefs']>;
}> {
  const clamped: WikiSavedCitations['clampedCitations'] = [];
  const resolved = await resolveEpisodeRefs(ctx, layer, bodyMd, pageSessionId);
  const ids = [...new Set(wikiCitations(resolved.bodyMd, pageSessionId).map((c) => c.sessionId))];
  if (!ids.length) return { bodyMd: resolved.bodyMd, clamped, episodeRefs: resolved.refs };
  const audioEnd = await sourceEnds(ctx, layer, ids);
  const body = setCitationEnds(
    resolved.bodyMd,
    (c) => {
      const end = audioEnd.get(c.sessionId);
      if (end == null || c.endSec == null || c.endSec <= end || c.endSec > end + CLAMP_PAST_END_SEC)
        return undefined;
      const to = Math.floor(end * 10) / 10;
      if (to <= c.startSec) return undefined;
      clamped.push({ ...c, endSec: to, sentEndSec: c.endSec });
      return to;
    },
    pageSessionId,
  );
  return { bodyMd: body, clamped, episodeRefs: resolved.refs };
}

/** Citation count and bad citations of a body just saved, with what the save changed. */
export async function savedCitations(
  ctx: ScopeCtx,
  layer: Layer,
  bodyMd: string,
  pageSessionId: string | null,
  clampedCitations: WikiSavedCitations['clampedCitations'],
  relabeledCitations: WikiSavedCitations['relabeledCitations'] = [],
  episodeRefs: NonNullable<WikiSavedCitations['episodeRefs']> = [],
): Promise<Omit<WikiSavedCitations, keyof WikiSavedReview>> {
  const cites = wikiCitations(bodyMd, pageSessionId);
  const audioEnd = await sourceEnds(ctx, layer, [...new Set(cites.map((c) => c.sessionId))]);
  const badCitations: WikiSavedCitations['badCitations'] = [];
  for (const c of cites) {
    const problem = citationProblem(c, audioEnd.get(c.sessionId));
    if (problem) badCitations.push({ ...c, problem });
  }
  const brokenCitations = doubleBracketCitations(bodyMd);
  return {
    citationCount: cites.length,
    badCitations,
    clampedCitations,
    relabeledCitations,
    ...(episodeRefs.length ? { episodeRefs } : {}),
    ...(brokenCitations.length ? { brokenCitations } : {}),
  };
}

/**
 * `strictCitations`: refuse a save whose stored body has citations wiki.lint would flag (source
 * ranges, double-bracketed citations and, with document citations, quotes not found in an
 * approved document). Throwing rolls the whole save back.
 */
export async function refuseBadCitations(
  ctx: Ctx,
  row: PageRow,
  cited: Pick<WikiSavedCitations, 'badCitations' | 'brokenCitations'>,
): Promise<void> {
  const range = (c: { startSec: number; endSec?: number | null }) =>
    c.endSec != null ? `${c.startSec}-${c.endSec}` : `${c.startSec}`;
  const problems = [
    ...cited.badCitations.map((c) => `[${c.label}](@${c.sessionId}:${range(c)}): ${c.problem}`),
    ...(cited.brokenCitations ?? []).map(
      (b) => `${b}: written in double brackets, saves no citation`,
    ),
    ...(await docCitationProblems(ctx.db, row.showId, row.bodyMd)).map(
      (d) => `[${d.label}](@doc:${d.docId}): ${d.status}`,
    ),
  ];
  if (!problems.length) return;
  const shown = problems.slice(0, 10).join('; ');
  const more = problems.length > 10 ? ` (and ${problems.length - 10} more)` : '';
  throw badRequest(
    `strictCitations: nothing was saved. ${problems.length} citation${problems.length === 1 ? '' : 's'} would be flagged by wiki_lint: ${shown}${more}. Fix ${problems.length === 1 ? 'it' : 'them'} and save again (problems are as wiki_lint describes them), or leave out strictCitations to save now and fix afterwards.`,
  );
}

/** wiki.lint's toolWords check, unless the variant turns it off (Study: config toolWords false). */
export const lintToolWords = (bodyMd: string): string[] =>
  knowledgeWorkerConfig().toolWords === false ? [] : toolWords(bodyMd);

/**
 * A page's layout issues: its kind's fixed sections (layoutIssues), and on a theme page (Study's
 * themeKind) a key-claims list outside 5–12 items.
 */
export function pageLayoutIssues(bodyMd: string, kind: string, sessionId: string | null): string[] {
  const issues = layoutIssues(bodyMd, kind, sessionId, knowledgeWorkerConfig().layout);
  const themeKind = knowledgeWorkerExtensions()?.themeKind;
  const keyClaims = themeKind && kind === themeKind ? themeKeyClaimsIssue(bodyMd) : null;
  return keyClaims ? [...issues, keyClaims] : issues;
}

/**
 * wiki.lint `unheardLinks` (#427): each citation's tagging links to person pages none of whose
 * name words occur in the source's words around the cited range. Sources without words there
 * (or a host without sourceText) are not checked.
 */
export async function unheardLinks(
  ctx: ScopeCtx,
  layer: Layer,
  bodies: Pick<PageRow, 'id' | 'title' | 'kind' | 'bodyMd' | 'sessionId'>[],
  byName: Map<string, string>,
  listMax = UNHEARD_LIST_MAX,
): Promise<{ list: WikiLint['unheardLinks']; total: number }> {
  const host = knowledgeWorkerHost();
  if (!host.sourceText) return { list: [], total: 0 };
  type Check = {
    page: number;
    block: { text: string; markdown: string };
    cite: WikiCitation;
    targets: { link: string; pageId: string }[];
  };
  const checks: Check[] = [];
  for (const [pi, p] of bodies.entries()) {
    for (const block of wikiBlocks(p.bodyMd, p.sessionId)) {
      if (!block.claims.length) continue;
      const targets = claimTargets(block);
      for (const [i, claim] of block.claims.entries()) {
        const resolved = targets[i]!.flatMap((link) => {
          const pageId = byName.get(normTitle(link));
          return pageId && pageId !== p.id ? [{ link, pageId }] : [];
        });
        if (resolved.length)
          checks.push({ page: pi, block, cite: claim.citation, targets: resolved });
      }
    }
  }
  if (!checks.length) return { list: [], total: 0 };
  checks.splice(UNHEARD_MAX_CHECKS);
  const targetIds = [...new Set(checks.flatMap((c) => c.targets.map((t) => t.pageId)))];
  const words = new Map<string, Set<string>>();
  // People only: topics and bits are often talked about without their page's name.
  for (let i = 0; i < targetIds.length; i += 90)
    for (const t of await ctx.db
      .select({ id: pages.id, title: pages.title, aliases: pages.aliases, kind: pages.kind })
      .from(pages)
      .where(inArray(pages.id, targetIds.slice(i, i + 90))))
      if (t.kind === 'person') words.set(t.id, nameWords([t.title, ...t.aliases]));
  const ranges = checks.map((c, i) => ({
    i,
    sourceId: c.cite.sessionId,
    startSec: c.cite.startSec - HEARD_PAD_SEC,
    endSec: (c.cite.endSec ?? c.cite.startSec + HEARD_OPEN_SEC) + HEARD_PAD_SEC,
  }));
  const heard = await host.sourceText(ctx, layer.teamId, ranges).catch((e) => {
    console.warn(`wiki.lint unheardLinks skipped: ${(e as Error).message}`);
    return new Map<number, string>();
  });
  const out = new Map<number, WikiLint['unheardLinks'][number]>();
  const raw = (t: string) => (t.length > 300 ? `${t.slice(0, 299)}…` : t.trim());
  let total = 0;
  for (const [i, c] of checks.entries()) {
    const text = heard.get(i);
    if (!text) continue;
    const heardWords = new Set(text.split(/[^\p{L}\p{N}]+/u));
    const missing = c.targets.filter((t) => {
      const w = words.get(t.pageId);
      // A longer name word also counts inside another word: "yannispappascomedy.com".
      return (
        w?.size &&
        ![...w].some(
          (x) =>
            heardWords.has(x) || heardWords.has(`${x}s`) || (x.length >= 6 && text.includes(x)),
        )
      );
    });
    if (!missing.length) continue;
    if (++total > listMax) continue;
    const p = bodies[c.page]!;
    const entry = out.get(c.page) ?? {
      pageId: p.id,
      title: p.title,
      kind: p.kind as WikiKind,
      items: [],
    };
    entry.items.push({
      excerpt: c.block.text.length > 160 ? `${c.block.text.slice(0, 159)}…` : c.block.text,
      markdown: raw(c.block.markdown),
      sessionId: c.cite.sessionId,
      startSec: c.cite.startSec,
      ...(c.cite.endSec !== undefined ? { endSec: c.cite.endSec } : {}),
      links: [...new Set(missing.map((t) => t.link))],
    });
    out.set(c.page, entry);
  }
  return { list: [...out.values()], total };
}

/** Review items a save lists per kind at most (the counts are complete). */
const SAVED_REVIEW_MAX = 5;

/**
 * The review items wiki.lint would list for one page just saved (#433): its tagWarnings and
 * unheardLinks as counts plus the first few. Empty when the page has none.
 */
export async function pageReview(
  ctx: ScopeCtx,
  layer: Layer,
  row: PageRow,
  byName: Map<string, string>,
): Promise<WikiSavedReview> {
  const warnings = tagWarnings(row.bodyMd, row.sessionId);
  const seconds = proseSeconds(row.bodyMd);
  const wide = wideCitations(row.bodyMd, row.sessionId);
  const tool = lintToolWords(row.bodyMd);
  const layout = pageLayoutIssues(row.bodyMd, row.kind, row.sessionId);
  const unheard = await unheardLinks(ctx, layer, [row], byName, SAVED_REVIEW_MAX);
  return {
    reviewItems:
      seconds.length + wide.length + tool.length + layout.length + warnings.length + unheard.total,
    ...(seconds.length ? { proseSeconds: seconds } : {}),
    ...(wide.length ? { wideCitations: wide } : {}),
    ...(tool.length ? { toolWords: tool } : {}),
    ...(layout.length ? { layout } : {}),
    ...(warnings.length
      ? {
          tagWarnings: {
            count: warnings.length,
            blocks: warnings.slice(0, SAVED_REVIEW_MAX).map(({ markdown: _, ...w }) => w),
          },
        }
      : {}),
    ...(unheard.total
      ? {
          unheardLinks: {
            count: unheard.total,
            items: unheard.list.flatMap((p) => p.items.map(({ markdown: _, ...i }) => i)),
          },
        }
      : {}),
  };
}
