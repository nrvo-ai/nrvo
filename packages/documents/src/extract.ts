// Text extraction: raw bytes → readable text cut into sections (what agents read and anchors
// name). Pure (no database, no network).
//
// - HTML: Readability (the Firefox reader view's algorithm) picks the article out of the page
//   chrome; its headings (h1–h6) start sections, numbered by level ("2", "2.1"). When it keeps
//   too little of the page (reference pages of many sibling sections, where it picks one), the
//   page's explicit content root (or the body), with its chrome removed, is walked instead.
// - PDF: unpdf (pdf.js) gives each page's text. Headings come from the PDF's outline (bookmarks)
//   when its titles are found as lines, else from numbered heading lines ("3.2 Method"); without
//   either, each page is a section ("p3").
// - Plain text: one section per paragraph group under a heading-looking line, else one section.
//
// Fetched bytes are hostile input. Limits (ExtractLimits) are checked before parsing — HTML
// size, element count and nesting depth (deep nesting makes Readability quadratic and overflows
// the stack), PDF page count — and after — total characters and sections. A breach throws
// ExtractRefused. Jobs run extraction in a worker thread with a timeout and a memory cap too
// (extractWorker.ts), so nothing here can block the worker's event loop.

import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { extractOutline, extractText, getDocumentProxy } from 'unpdf';
import { PART_SEPARATOR } from './sections.ts';

/** Extraction refused or failed for a reason retrying cannot fix. */
export class ExtractRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ExtractLimits {
  /** HTML bytes handed to the parser. */
  maxHtmlBytes: number;
  /** Start tags in the HTML. */
  maxElements: number;
  /** Element nesting depth (elements with optional end tags and void elements not counted). */
  maxDepth: number;
  maxPdfPages: number;
  /** Characters of extracted text, and sections. */
  maxChars: number;
  maxSections: number;
}

export const DEFAULT_EXTRACT_LIMITS: ExtractLimits = {
  maxHtmlBytes: 5 * 1024 * 1024,
  maxElements: 150_000,
  maxDepth: 256,
  maxPdfPages: 500,
  maxChars: 3_000_000,
  maxSections: 2_000,
};

// Void elements and elements whose end tag may be omitted: they don't deepen the nesting count.
const NO_DEPTH = new Set(
  'area base br col embed hr img input link meta param source track wbr p li dt dd tr td th thead tbody tfoot colgroup caption option optgroup rt rp html head body'.split(
    ' ',
  ),
);

/** Size, element-count and nesting checks before any HTML parser sees the text. */
export function preflightHtml(html: string, limits: ExtractLimits): void {
  const bytes = Buffer.byteLength(html);
  if (bytes > limits.maxHtmlBytes)
    throw new ExtractRefused(
      'too_large',
      `HTML is ${bytes} bytes (limit ${limits.maxHtmlBytes} for extraction)`,
    );
  const stack: string[] = [];
  let elements = 0;
  let lower: string | null = null;
  const tag = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*?(\/?)>|<!--[\s\S]*?-->/g;
  for (let m = tag.exec(html); m; m = tag.exec(html)) {
    if (!m[2]) continue; // a comment
    const name = m[2].toLowerCase();
    if (m[1]) {
      // Close up to the matching open tag (tolerates misnesting like real parsers).
      const at = stack.lastIndexOf(name);
      if (at >= 0) stack.length = at;
      continue;
    }
    if (++elements > limits.maxElements)
      throw new ExtractRefused('too_many_elements', `HTML has over ${limits.maxElements} elements`);
    if (m[3] || NO_DEPTH.has(name)) continue;
    if (name === 'script' || name === 'style') {
      // Skip raw text up to the closing tag.
      lower ??= html.toLowerCase();
      const end = lower.indexOf(`</${name}`, tag.lastIndex);
      tag.lastIndex = end < 0 ? html.length : end;
      continue;
    }
    stack.push(name);
    if (stack.length > limits.maxDepth)
      throw new ExtractRefused('too_deep', `HTML nests elements more than ${limits.maxDepth} deep`);
  }
}

/** Character and section caps on an extraction result. */
function checkOutput(r: Extracted, limits: ExtractLimits): Extracted {
  if (r.text.length > limits.maxChars)
    throw new ExtractRefused(
      'too_much_text',
      `Extracted text is ${r.text.length} characters (limit ${limits.maxChars})`,
    );
  // Counted before long sections are split, so a page that extracted before splitting still
  // does; parts are bounded by maxChars (every part but a section's last is at least a third of
  // MAX_SECTION_CHARS).
  const sections = r.sections.filter((s) => !s.path.includes(PART_SEPARATOR)).length;
  if (sections > limits.maxSections)
    throw new ExtractRefused(
      'too_many_sections',
      `Extracted ${sections} sections (limit ${limits.maxSections})`,
    );
  return r;
}

export interface Section {
  /**
   * Heading numbering ("2.1"), outline path or page ("p3"). A long section is split into parts:
   * the first keeps the path, the next ones add `~2`, `~3`… ("2.1~2"); see basePath.
   */
  path: string;
  heading: string;
  /** The headings from the top of the document down to this section's own (the outline trail). */
  trail: string[];
  level: number;
  /** [start, end) in the snapshot's text. */
  start: number;
  end: number;
  page: number | null;
}

export interface Extracted {
  title: string | null;
  text: string;
  sections: Section[];
  licence: string | null;
  extractor: string;
}

export const EXTRACTOR_VERSION = 'documents/3';

/**
 * A section longer than this (characters) is split into parts at paragraph, then sentence, then
 * word boundaries, so search ranks and reads passages, not whole heading-less pages.
 */
export const MAX_SECTION_CHARS = 3_000;

/** Where to cut text[start, end) at most `max` characters in: a paragraph, sentence or word end. */
function cutPoint(text: string, start: number, end: number, max: number): number {
  const limit = start + max;
  if (end <= limit) return end;
  const min = start + Math.floor(max / 3);
  const window = text.slice(min, limit);
  // Sentence ends: Latin punctuation before a space, or CJK full stops (no space follows them).
  for (const re of [/\n\s*\n/g, /[.!?…][)"'”’\]]*\s+|[。！？][」』）”’]*/g, /\s+/g]) {
    let last = -1;
    for (const m of window.matchAll(re)) last = (m.index ?? 0) + m[0].length;
    if (last > 0) return min + last;
  }
  // No boundary at all: a hard cut, never between the two halves of a surrogate pair.
  const code = text.charCodeAt(limit - 1);
  return code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
}

/** Split sections longer than `max` characters into parts with the same heading and trail. */
export function splitLongSections(
  text: string,
  sections: Section[],
  max = MAX_SECTION_CHARS,
): Section[] {
  const out: Section[] = [];
  for (const s of sections) {
    if (s.end - s.start <= max) {
      out.push(s);
      continue;
    }
    let at = s.start;
    let part = 1;
    while (at < s.end) {
      const cut = cutPoint(text, at, s.end, max);
      out.push({
        ...s,
        path: part === 1 ? s.path : `${s.path}${PART_SEPARATOR}${part}`,
        start: at,
        end: cut,
      });
      at = cut;
      part++;
    }
  }
  return out;
}

const BLOCKS = new Set(
  'p div section article main header footer aside nav ul ol li pre blockquote table thead tbody tfoot tr td th figure figcaption dl dt dd details summary h1 h2 h3 h4 h5 h6 hr form fieldset address'.split(
    ' ',
  ),
);
const SKIP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'math', 'button']);
const HEADING = /^h([1-6])$/;

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Collects blocks of text and headings into text + numbered sections. */
class SectionBuilder {
  text = '';
  sections: Section[] = [];
  private counters: number[] = [];
  private stack: { level: number; heading: string }[] = [];
  private baseLevel: number | null = null;
  private page: number | null = null;
  private readonly title: string | null;

  constructor(title: string | null) {
    this.title = title;
  }

  setPage(page: number): void {
    this.page = page;
  }

  heading(raw: string, level: number, path?: string): void {
    const heading = squash(raw);
    if (!heading) return;
    this.closeLast();
    let p = path;
    if (!p) {
      if (this.baseLevel === null || level < this.baseLevel) this.baseLevel = level;
      const depth = level - this.baseLevel;
      this.counters = this.counters.slice(0, depth + 1);
      while (this.counters.length < depth + 1) this.counters.push(0);
      this.counters[depth] = (this.counters[depth] ?? 0) + 1;
      for (let i = 0; i < depth; i++) if (!this.counters[i]) this.counters[i] = 1;
      p = this.counters.join('.');
    }
    while (this.stack.length && this.stack.at(-1)!.level >= level) this.stack.pop();
    this.stack.push({ level, heading });
    const trail = this.stack.map((h) => h.heading);
    const start = this.text.length;
    this.text += `${heading}\n\n`;
    this.sections.push({ path: p, heading, trail, level, start, end: start, page: this.page });
  }

  block(raw: string, preformatted = false): void {
    const t = preformatted ? raw.replace(/\s+$/, '') : squash(raw);
    if (!t) return;
    if (this.sections.length === 0)
      this.sections.push({
        path: '0',
        heading: this.title ?? '(start)',
        trail: [this.title ?? '(start)'],
        level: 0,
        start: 0,
        end: 0,
        page: this.page,
      });
    this.text += `${t}\n\n`;
  }

  private closeLast(): void {
    const last = this.sections.at(-1);
    if (last) last.end = this.text.length;
  }

  finish(): { text: string; sections: Section[] } {
    this.closeLast();
    // Trim the trailing blank lines (text and section ends).
    const text = this.text.replace(/\s+$/, '');
    const sections = this.sections
      .map((s) => ({ ...s, end: Math.min(s.end, text.length) }))
      .filter((s) => s.end > s.start);
    return { text, sections: splitLongSections(text, sections) };
  }
}

// biome-ignore lint/suspicious/noExplicitAny: linkedom's DOM types are loose
type El = any;

function walk(el: El, out: SectionBuilder): void {
  for (const child of el.children ?? []) {
    const tag = String(child.tagName ?? '').toLowerCase();
    if (SKIP.has(tag)) continue;
    const h = HEADING.exec(tag);
    if (h) {
      out.heading(child.textContent ?? '', Number(h[1]));
      continue;
    }
    if (tag === 'pre') {
      out.block(child.textContent ?? '', true);
      continue;
    }
    const hasBlockChild = [...(child.children ?? [])].some((c: El) =>
      BLOCKS.has(String(c.tagName ?? '').toLowerCase()),
    );
    if (hasBlockChild) walk(child, out);
    else out.block(child.textContent ?? '');
  }
}

/** HTML → article text and sections. `url` resolves relative links (licence). */
export function extractHtml(
  html: string,
  url: string,
  limits: ExtractLimits = DEFAULT_EXTRACT_LIMITS,
): Extracted {
  preflightHtml(html, limits);
  try {
    return checkOutput(parseArticle(html, url), limits);
  } catch (e) {
    if (e instanceof RangeError)
      throw new ExtractRefused('too_deep', `HTML is too deeply nested to parse (${e.message})`);
    throw e;
  }
}

/** Explicit content roots, first match wins (`article` only when the page has exactly one). */
const CONTENT_ROOTS = ['#docContent', 'main', '[role="main"]'];
/** Page chrome removed from the content root before it is measured or walked. */
const CHROME = [
  'nav',
  'header',
  'footer',
  'aside',
  '[role="navigation"]',
  '[role="banner"]',
  '[role="contentinfo"]',
  '[role="complementary"]',
  '[aria-hidden="true"]',
  '[hidden]',
  // DocBook's Prev/Up/Next tables (PostgreSQL's manual and many others).
  '.navheader',
  '.navfooter',
  ...SKIP,
].join(', ');
/**
 * Readability's text under this share of the cleaned content root's (link text not counted)
 * means it kept one block of a many-section page: the root is walked instead.
 */
export const MIN_READABILITY_COVERAGE = 0.7;

/** Squashed text length of `el` without the text of its links (menus, tables of contents). */
function proseLength(el: El): number {
  let n = squash(el.textContent ?? '').length;
  for (const a of el.querySelectorAll('a')) n -= squash(a.textContent ?? '').length;
  return n;
}

/** The page's content root (or its body), with page chrome removed. */
function contentRoot(html: string): El {
  const { document } = parseHTML(html);
  let root: El = null;
  for (const sel of CONTENT_ROOTS) {
    root = document.querySelector(sel);
    if (root) break;
  }
  if (!root) {
    const articles = document.querySelectorAll('article');
    if (articles.length === 1) root = articles[0];
  }
  // A form around the whole page (ASP.NET) is an ancestor of the root, never inside it; with no
  // root, the body may be such a form's only parent, so forms stay.
  const chrome = root ? `${CHROME}, form` : CHROME;
  root ??= document.body;
  for (const el of [...root.querySelectorAll(chrome)]) el.remove();
  return root;
}

function parseArticle(html: string, url: string): Extracted {
  const { document } = parseHTML(html);
  const licenceEl =
    document.querySelector('link[rel~="license"]') ??
    document.querySelector('a[rel~="license"]') ??
    document.querySelector('meta[name="dc.rights" i], meta[name="license" i]');
  const licenceRaw = licenceEl?.getAttribute('href') ?? licenceEl?.getAttribute('content') ?? null;
  let licence: string | null = null;
  if (licenceRaw) {
    try {
      licence = new URL(licenceRaw, url).toString();
    } catch {
      licence = licenceRaw;
    }
  }
  const pageTitle = squash(document.querySelector('title')?.textContent ?? '') || null;
  let article: { title?: string | null; content?: string | null } | null = null;
  try {
    // Readability mutates the document it reads: the content root comes from its own parse.
    article = new Readability(document as unknown as ConstructorParameters<typeof Readability>[0], {
      keepClasses: false,
    }).parse();
  } catch {
    article = null;
  }
  const title = squash(article?.title ?? '') || pageTitle;
  const readable = article?.content
    ? parseHTML(`<!doctype html><html><body>${article.content}</body></html>`).document.body
    : null;
  const root = contentRoot(html);
  const useRoot = !readable || proseLength(readable) < MIN_READABILITY_COVERAGE * proseLength(root);
  const builder = new SectionBuilder(title);
  walk(useRoot ? root : readable, builder);
  const { text, sections } = builder.finish();
  const kind = useRoot ? 'html-root' : 'html-readability';
  return { title, text, sections, licence, extractor: `${EXTRACTOR_VERSION}/${kind}` };
}

const NUMBERED_HEADING = /^((?:\d+|[A-Z])(?:\.\d+){0,3})\.?\s+(\p{Lu}[^\n]{1,90})$/u;

/** PDF bytes → text with sections from the outline, numbered headings, or pages. */
export async function extractPdf(
  bytes: Uint8Array,
  limits: ExtractLimits = DEFAULT_EXTRACT_LIMITS,
): Promise<Extracted> {
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  if (pdf.numPages > limits.maxPdfPages)
    throw new ExtractRefused(
      'too_many_pages',
      `PDF has ${pdf.numPages} pages (limit ${limits.maxPdfPages})`,
    );
  const { text: pages } = await extractText(pdf, { mergePages: false });
  let outlineTitles: string[] = [];
  try {
    const outline = (await extractOutline(pdf)) as unknown as
      | { title: string; items?: unknown[] }[]
      | null;
    const flat = (items: { title: string; items?: unknown[] }[] | undefined): string[] =>
      (items ?? []).flatMap((i) => [
        squash(i.title),
        ...flat(i.items as { title: string; items?: unknown[] }[]),
      ]);
    outlineTitles = flat(outline ?? undefined).filter(Boolean);
  } catch {
    outlineTitles = [];
  }
  let title: string | null = null;
  try {
    const meta = (await pdf.getMetadata()) as { info?: { Title?: string } };
    title = squash(meta.info?.Title ?? '') || null;
  } catch {
    title = null;
  }
  const lines = pages.map((p) => p.split('\n').map(squash));
  const outlineSet = new Set(outlineTitles.map((t) => t.toLowerCase()));
  const isHeading = (line: string): { level: number; path?: string } | null => {
    if (!line || line.length > 100) return null;
    if (outlineSet.size && outlineSet.has(line.toLowerCase())) {
      const m = NUMBERED_HEADING.exec(line);
      return m ? { level: m[1]!.split('.').length, path: m[1] } : { level: 1 };
    }
    if (outlineSet.size) return null;
    const m = NUMBERED_HEADING.exec(line);
    return m ? { level: m[1]!.split('.').length, path: m[1] } : null;
  };
  const headingCount = lines.flat().filter((l) => isHeading(l)).length;
  const builder = new SectionBuilder(title);
  let extractor = `${EXTRACTOR_VERSION}/pdf-pages`;
  if (headingCount >= 2) {
    extractor = `${EXTRACTOR_VERSION}/pdf-${outlineSet.size ? 'outline' : 'numbered'}`;
    const seen = new Set<string>();
    for (const [i, pageLines] of lines.entries()) {
      builder.setPage(i + 1);
      let para: string[] = [];
      const flush = () => {
        builder.block(para.join(' '));
        para = [];
      };
      for (const line of pageLines) {
        const h = isHeading(line);
        if (h && !(h.path && seen.has(h.path))) {
          flush();
          if (h.path) seen.add(h.path);
          builder.heading(line, h.level, h.path);
        } else if (!line) flush();
        else para.push(line);
      }
      flush();
    }
  } else {
    for (const [i, pageLines] of lines.entries()) {
      builder.setPage(i + 1);
      builder.heading(`Page ${i + 1}`, 1, `p${i + 1}`);
      builder.block(pageLines.filter(Boolean).join(' '));
    }
  }
  const { text, sections } = builder.finish();
  return checkOutput({ title, text, sections, licence: null, extractor }, limits);
}

/** Plain text → sections under heading-looking lines (markdown "#", or numbered). */
export function extractPlain(
  body: string,
  limits: ExtractLimits = DEFAULT_EXTRACT_LIMITS,
): Extracted {
  if (body.length > limits.maxChars)
    throw new ExtractRefused(
      'too_much_text',
      `Text is ${body.length} characters (limit ${limits.maxChars})`,
    );
  const builder = new SectionBuilder(null);
  for (const chunk of body.replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const first = chunk.trim().split('\n')[0] ?? '';
    const md = /^(#{1,6})\s+(.+)$/.exec(first);
    if (md && !chunk.trim().includes('\n')) builder.heading(md[2]!, md[1]!.length);
    else builder.block(chunk);
  }
  const { text, sections } = builder.finish();
  return checkOutput(
    { title: null, text, sections, licence: null, extractor: `${EXTRACTOR_VERSION}/text` },
    limits,
  );
}

/** Extract by content type; null when the type has no extractor. */
export async function extractDocument(
  bytes: Uint8Array,
  contentType: string,
  url: string,
  limits: ExtractLimits = DEFAULT_EXTRACT_LIMITS,
): Promise<Extracted | null> {
  if (contentType === 'application/pdf') return extractPdf(bytes, limits);
  const isHtml = contentType === 'text/html' || contentType === 'application/xhtml+xml';
  const isText = contentType === 'text/plain' || contentType === 'text/markdown';
  if (!isHtml && !isText) return null;
  if (isHtml && bytes.length > limits.maxHtmlBytes)
    throw new ExtractRefused(
      'too_large',
      `HTML is ${bytes.length} bytes (limit ${limits.maxHtmlBytes} for extraction)`,
    );
  const text = new TextDecoder('utf-8').decode(bytes);
  return isHtml ? extractHtml(text, url, limits) : extractPlain(text, limits);
}
