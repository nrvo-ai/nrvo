// A wiki body cut into its heading sections, and long sections into chunks at block boundaries
// (search by meaning embeds the chunks; keyword search ranks the sections). Pure: shared by the
// Postgres module (meaning.ts, ops/search.ts) and its Workers copy.

import { plainText } from './contract/index.ts';

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;

export interface Section {
  /** Headings from the top of the page down to this part ([] before the first heading). */
  trail: string[];
  markdown: string;
}

/** A body cut at its Markdown headings (not inside code fences), each part with its trail. */
export function pageSections(bodyMd: string): Section[] {
  const out: Section[] = [{ trail: [], markdown: '' }];
  const stack: { level: number; text: string }[] = [];
  let fenced = false;
  for (const line of bodyMd.split('\n')) {
    if (FENCE.test(line)) fenced = !fenced;
    const h = fenced ? null : HEADING.exec(line);
    if (h) {
      const level = h[1]!.length;
      while (stack.length && stack.at(-1)!.level >= level) stack.pop();
      stack.push({ level, text: plainText(h[2]!).trim() });
      out.push({ trail: stack.map((s) => s.text), markdown: '' });
      continue;
    }
    out.at(-1)!.markdown += `${line}\n`;
  }
  return out.filter((s) => s.trail.length || s.markdown.trim());
}

/** Characters of plain text per chunk, about (a long section is cut at block boundaries). */
const CHUNK_CHARS = 1500;
/** Chunks shorter than this say too little to embed on their own. */
const CHUNK_MIN_CHARS = 20;
/** Characters of one embedded text at most. */
const EMBED_MAX_CHARS = 6000;

export interface WikiChunk {
  trail: string[];
  /** The chunk as read (links and citations as their labels). */
  text: string;
  /** What is embedded: page title and heading trail, then the text. */
  input: string;
}

/** A page's chunks: its sections, long ones cut at blank lines and list items. */
export function wikiChunks(title: string, bodyMd: string): WikiChunk[] {
  const out: WikiChunk[] = [];
  for (const s of pageSections(bodyMd)) {
    const blocks = s.markdown
      .split(/\n(?=\s*\n)|\n(?=\s{0,3}(?:[-*+]|\d{1,3}[.)])\s)/)
      .map((b) => plainText(b).replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    let cur = '';
    const flush = () => {
      if (cur.length >= CHUNK_MIN_CHARS || (cur && !out.length)) {
        const head = [title, ...s.trail].join(' > ');
        out.push({
          trail: s.trail,
          text: cur,
          input: `${head}\n\n${cur}`.slice(0, EMBED_MAX_CHARS),
        });
      }
      cur = '';
    };
    for (const b of blocks) {
      if (cur && cur.length + b.length + 1 > CHUNK_CHARS) flush();
      cur = cur ? `${cur} ${b}` : b;
    }
    flush();
  }
  return out;
}
