// A wiki page body rendered as GitHub-flavoured Markdown (tables, strikethrough, task lists) into
// React elements. Raw HTML is skipped, never parsed.
// Only http(s) links, in-app paths (/wiki/…, /sessions/…) and [[Title]] / [[Title|label]] wiki
// links stay clickable: `urlTransform` blanks every other URL and the `a` renderer shows a blank
// link as its text. Images render as their alt text. [[…]] links resolve against the show's page
// titles and aliases; an unknown title renders dim with a "No page named …" tooltip. Inside a table
// cell an aliased link escapes its pipe, as GFM requires: [[Title\|label]].
// Citations — [label](/sessions/<id>?t=<sec>&to=<sec>) — render as chips with the session title
// and the range, the label as their tooltip. Titles come from `sessionTitle` (useSessionTitles:
// one sessions.list of the page's show, not one request per link). The short forms
// [label](@<start>-<end>) / [@<start>-<end>] (the page's own `sessionId`) and
// [label](@<sessionId>:<start>-<end>) / [@<sessionId>:<start>-<end>] render as the same chip.
// Document citations — [label](@doc:<docId>#"quote") — render as a document chip only when the
// variant's UiAdapter has docCitationHref; otherwise they stay the text they always were.
// Links, page URLs and citation URLs come from the variant through UiProvider (useUi).

import {
  BARE_CITATION,
  citationRange,
  docCitations,
  shortCitationRef,
  WIKI_LINK,
} from '@nrvo/knowledge/contract';
import { FileTextIcon, PlayIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import Markdown, { type Components, type Options, type UrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { fmtClock as fmtSec } from '../lib/time';
import { cn } from '../lib/utils';
import { markdownTableComponents } from '../patterns/markdownTable';
import { Tooltip } from '../patterns/Tooltip';
import { type DocRef, type UiAdapter, useUi } from '../provider';
import type { DocTitle, SessionTitle, WikiResolver } from './shared';

const WIKI_SCHEME = 'wikititle:';
const IN_APP = /^\/(wiki|sessions)\//;
const SESSION_HREF = /^\/sessions\/([A-Za-z0-9_-]+)\/?\?(.*)$/;
/** A plain in-app page link written in a body: mapped through the adapter's URL builders. */
const WIKI_PAGE_HREF = /^\/wiki\/([^/?#]+)$/;
const SESSION_PAGE_HREF = /^\/sessions\/([^/?#]+)$/;

const decodeSegment = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** A document citation the remark plugin found (`[label](@doc:<id>#"quote")`), as a link URL. */
const DOC_SCHEME = 'docref:';
/** `@doc:<id>#"quote"` when Markdown parsed it as a link itself (a quote without spaces). */
const DOC_HREF = /^@doc:([A-Za-z0-9_.-]{1,64})#"([^"\n]+)"$/;

const urlTransform: UrlTransform = (url) =>
  url.startsWith(WIKI_SCHEME) ||
  url.startsWith(DOC_SCHEME) ||
  url.startsWith('@') ||
  /^https?:\/\//i.test(url) ||
  IN_APP.test(url)
    ? url
    : '';

// ── remark plugin: [[Title]] / [[Title|label]] inside text nodes become links ──────────────────

interface MdNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
}

function splitText(value: string): MdNode[] | null {
  WIKI_LINK.lastIndex = 0;
  if (!WIKI_LINK.test(value)) return null;
  WIKI_LINK.lastIndex = 0;
  const out: MdNode[] = [];
  let last = 0;
  for (let m = WIKI_LINK.exec(value); m; m = WIKI_LINK.exec(value)) {
    if (m.index > last) out.push({ type: 'text', value: value.slice(last, m.index) });
    const title = (m[1] ?? '').trim();
    const label = (m[2] ?? '').trim() || title;
    out.push({
      type: 'link',
      url: WIKI_SCHEME + encodeURIComponent(title),
      children: [{ type: 'text', value: label }],
    });
    last = m.index + m[0].length;
  }
  if (last < value.length) out.push({ type: 'text', value: value.slice(last) });
  return out;
}

/** Bare short citations `[@1664-1760]` in a text node become `@…` links with no text. */
function splitBare(value: string): MdNode[] {
  const out: MdNode[] = [];
  let last = 0;
  for (const m of value.matchAll(BARE_CITATION)) {
    if (!shortCitationRef(m[1] ?? '')) continue;
    if (m.index > last) out.push({ type: 'text', value: value.slice(last, m.index) });
    out.push({ type: 'link', url: `@${m[1]}`, children: [] });
    last = m.index + m[0].length;
  }
  if (!last) return [{ type: 'text', value }];
  if (last < value.length) out.push({ type: 'text', value: value.slice(last) });
  return out;
}

/**
 * Document citations whose quote has spaces aren't Markdown links (the destination can't hold
 * spaces), so they reach us as text: `[label](@doc:<id>#"quote" before="…")` becomes a `docref:`
 * link. Only when the variant renders document citations (UiAdapter.docCitationHref).
 */
function splitDocs(value: string): MdNode[] {
  if (!value.includes('@doc:')) return [{ type: 'text', value }];
  const out: MdNode[] = [];
  let last = 0;
  for (const c of docCitations(value)) {
    if (c.start > last) out.push({ type: 'text', value: value.slice(last, c.start) });
    const ref: DocRef = { docId: c.docId, exact: c.exact, prefix: c.prefix, suffix: c.suffix };
    out.push({
      type: 'link',
      url: DOC_SCHEME + encodeURIComponent(JSON.stringify(ref)),
      children: [{ type: 'text', value: c.label }],
    });
    last = c.end;
  }
  if (!last) return [{ type: 'text', value }];
  if (last < value.length) out.push({ type: 'text', value: value.slice(last) });
  return out;
}

function walk(node: MdNode, docs: boolean) {
  if (!node.children || node.type === 'link' || node.type === 'linkReference') return;
  const next: MdNode[] = [];
  for (const child of node.children) {
    if (child.type === 'text' && child.value) {
      for (const doc of docs ? splitDocs(child.value) : [child]) {
        if (doc.type !== 'text' || !doc.value) {
          next.push(doc);
          continue;
        }
        for (const part of splitText(doc.value) ?? [doc])
          if (part.type === 'text' && part.value?.includes('[@'))
            next.push(...splitBare(part.value));
          else next.push(part);
      }
      continue;
    }
    walk(child, docs);
    next.push(child);
  }
  node.children = next;
}

const remarkWikiLinks = () => (tree: MdNode) => walk(tree, false);
const remarkWikiAndDocLinks = () => (tree: MdNode) => walk(tree, true);

function parseDocRef(href: string): DocRef | null {
  if (href.startsWith(DOC_SCHEME)) {
    try {
      const ref = JSON.parse(decodeURIComponent(href.slice(DOC_SCHEME.length))) as DocRef;
      return typeof ref?.docId === 'string' && typeof ref.exact === 'string' ? ref : null;
    } catch {
      return null;
    }
  }
  // Markdown percent-encodes a link destination's quotes (`"` → `%22`).
  let decoded = href;
  try {
    decoded = decodeURIComponent(href);
  } catch {}
  const m = DOC_HREF.exec(decoded);
  return m ? { docId: m[1]!, exact: m[2]! } : null;
}

// ── renderers ─────────────────────────────────────────────────────────────────────────────────

const LINK_CLASS =
  'text-si-fg underline decoration-(--si-line-strong) underline-offset-2 hover-always:text-si-accent';

function components(
  ui: UiAdapter,
  resolve: WikiResolver,
  sessionTitle: SessionTitle,
  docTitle: DocTitle,
  pageSessionId: string | null | undefined,
): Components {
  const { Link } = ui;
  return {
    a({ href, children }) {
      if (!href) return <span>{children}</span>;
      if (href.startsWith(DOC_SCHEME) || href.startsWith('@doc:')) {
        const ref = ui.docCitationHref ? parseDocRef(href) : null;
        if (ref && ui.docCitationHref)
          return (
            <DocCitationChip
              href={ui.docCitationHref(ref)}
              title={docTitle(ref.docId)}
              quote={ref.exact}
            >
              {children}
            </DocCitationChip>
          );
        // Without document citations this is what it always was: a link Markdown can't follow.
        if (href.startsWith(DOC_SCHEME)) return <span>{children}</span>;
      }
      if (href.startsWith('@')) {
        // A short citation; without a session to resolve to it stays text (saves reject it).
        const short = shortCitationRef(href.slice(1), pageSessionId);
        if (!short?.sessionId)
          return <span className="text-si-dim">{children ?? `[${href}]`}</span>;
        const c = { ...short, sessionId: short.sessionId };
        return (
          <CitationChip
            href={ui.sourceCitationHref({
              sessionId: c.sessionId,
              startSec: c.startSec,
              endSec: c.endSec,
            })}
            title={sessionTitle(c.sessionId)}
            startSec={c.startSec}
            endSec={c.endSec}
          >
            {children}
          </CitationChip>
        );
      }
      const cite = SESSION_HREF.exec(href);
      const range = cite && citationRange(cite[2] ?? '');
      if (cite && range)
        return (
          <CitationChip
            href={ui.sourceCitationHref({ sessionId: cite[1]!, ...range, href })}
            title={sessionTitle(cite[1]!)}
            startSec={range.startSec}
            endSec={range.endSec}
          >
            {children}
          </CitationChip>
        );
      const wikiPage = WIKI_PAGE_HREF.exec(href);
      if (wikiPage)
        return (
          <Link href={ui.wikiPageHref(decodeSegment(wikiPage[1]!))} className={LINK_CLASS}>
            {children}
          </Link>
        );
      const sessionPage = SESSION_PAGE_HREF.exec(href);
      if (sessionPage)
        return (
          <Link href={ui.sessionHref(decodeSegment(sessionPage[1]!))} className={LINK_CLASS}>
            {children}
          </Link>
        );
      if (href.startsWith(WIKI_SCHEME)) {
        const title = decodeURIComponent(href.slice(WIKI_SCHEME.length));
        const page = resolve(title);
        if (page)
          return (
            <Link href={ui.wikiPageHref(page.id)} className={LINK_CLASS}>
              {children}
            </Link>
          );
        return <UnresolvedLink title={title}>{children}</UnresolvedLink>;
      }
      if (IN_APP.test(href))
        return (
          <Link href={href} className={LINK_CLASS}>
            {children}
          </Link>
        );
      return (
        <a href={href} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
          {children}
        </a>
      );
    },
    img({ alt }) {
      return <>{alt ?? ''}</>;
    },
    ...markdownTableComponents,
  };
}

function UnresolvedLink({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Tooltip content={`No page named “${title}”`}>
      <span
        data-slot="wiki-link-missing"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: focusable so keyboard users get the "no page" tooltip
        tabIndex={0}
        className="cursor-help text-si-dim underline decoration-dotted decoration-(--si-line-strong) underline-offset-2"
      >
        {children}
      </span>
    </Tooltip>
  );
}

const CHIP_CLASS =
  'mx-0.5 inline-flex max-w-full items-baseline gap-1.5 rounded-ctl border border-si-line bg-si-panel-2 px-1.5 py-px align-baseline text-[0.8rem] text-si-fg no-underline transition-colors hover-always:border-(--si-line-strong) hover-always:text-si-accent';

/**
 * A document citation: the document's title, its label (or the quote) as the tooltip. The quote
 * is also in the link's accessible name (visually hidden), since tooltips aren't announced.
 */
function DocCitationChip({
  href,
  title,
  quote,
  children,
}: {
  href: string;
  title: string | null | undefined;
  quote: string;
  children?: ReactNode;
}) {
  const { Link } = useUi();
  const name = title === undefined ? 'Document' : (title ?? 'Unknown document');
  const tip = children == null || children === '' ? `“${quote}”` : children;
  return (
    <Tooltip content={tip}>
      <Link href={href} data-slot="wiki-doc-citation" className={CHIP_CLASS}>
        <FileTextIcon aria-hidden="true" className="size-3 shrink-0 self-center text-si-dim" />
        <span className={cn('min-w-0 truncate', title === null && 'text-si-dim')}>{name}</span>
        <span className="sr-only">: “{quote}”</span>
      </Link>
    </Tooltip>
  );
}

function CitationChip({
  href,
  title,
  startSec,
  endSec,
  children,
}: {
  /** Null: the variant has no recording pages, so the chip is plain text. */
  href: string | null;
  title: string | null | undefined;
  startSec: number;
  endSec?: number;
  children?: ReactNode;
}) {
  const range =
    endSec != null && endSec > startSec
      ? `${fmtSec(startSec)}–${fmtSec(endSec)}`
      : fmtSec(startSec);
  const name = title === undefined ? 'Session' : (title ?? 'Unknown session');
  const { Link } = useUi();
  const body = (
    <>
      <PlayIcon aria-hidden="true" className="size-3 shrink-0 self-center text-si-dim" />
      <span className={cn('min-w-0 truncate', title === null && 'text-si-dim')}>{name}</span>
      <span className="shrink-0 font-mono text-[0.75rem] text-si-muted tabular-nums">{range}</span>
    </>
  );
  return (
    <Tooltip content={children} disabled={children == null || children === ''}>
      {href === null ? (
        <span data-slot="wiki-citation" className={CHIP_CLASS}>
          {body}
        </span>
      ) : (
        <Link href={href} data-slot="wiki-citation" className={CHIP_CLASS}>
          {body}
        </Link>
      )}
    </Tooltip>
  );
}

const noTitle: SessionTitle & DocTitle = () => undefined;

const PROSE_CLASS = [
  'text-[0.9rem] leading-relaxed text-si-fg break-words',
  '[&_p]:my-2 [&_h1]:mt-4 [&_h1]:mb-2 [&_h1]:text-xl [&_h1]:font-semibold',
  '[&_h2]:mt-4 [&_h2]:mb-2 [&_h2]:text-lg [&_h2]:font-semibold',
  '[&_h3]:mt-3 [&_h3]:mb-1 [&_h3]:text-base [&_h3]:font-semibold',
  '[&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5',
  '[&_blockquote]:border-l-2 [&_blockquote]:border-(--si-line-strong) [&_blockquote]:pl-3 [&_blockquote]:text-si-muted',
  '[&_code]:font-mono [&_code]:text-[0.85em] [&_pre]:overflow-x-auto [&_pre]:rounded-ctl [&_pre]:bg-si-panel-2 [&_pre]:p-3',
  '[&_hr]:my-4 [&_hr]:border-si-line [&_del]:text-si-muted',
  '[&_.contains-task-list]:list-none [&_.contains-task-list]:pl-1 [&_.task-list-item_input]:mr-1.5',
].join(' ');

export function WikiMarkdown({
  body,
  resolve,
  sessionTitle = noTitle,
  docTitle = noTitle,
  sessionId,
  className,
  remarkPlugins = [],
}: {
  body: string;
  resolve: WikiResolver;
  /** Names cited sessions (useSessionTitles); without it citations show "Session". */
  sessionTitle?: SessionTitle;
  /** Names cited documents (variants with documents); without it they show "Document". */
  docTitle?: DocTitle;
  /** The page's own session, which short citations without a session id cite. */
  sessionId?: string | null;
  className?: string;
  /**
   * The variant's own remark plugins, run after the built-in ones (GFM, [[links]], citations):
   * e.g. heading ids or claim anchors set on the syntax tree, so nothing edits the rendered DOM.
   */
  remarkPlugins?: NonNullable<Options['remarkPlugins']>;
}) {
  const ui = useUi();
  const links = ui.docCitationHref ? remarkWikiAndDocLinks : remarkWikiLinks;
  return (
    <div data-slot="wiki-markdown" className={cn(PROSE_CLASS, className)}>
      <Markdown
        skipHtml
        urlTransform={urlTransform}
        // biome-ignore lint/suspicious/noExplicitAny: a minimal local mdast shape instead of a types dep
        remarkPlugins={[remarkGfm, links as any, ...remarkPlugins]}
        components={components(ui, resolve, sessionTitle, docTitle, sessionId)}
      >
        {body}
      </Markdown>
    </div>
  );
}
