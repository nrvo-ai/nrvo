// File exports of a session. Authorization goes through the same ops as everything else.

import { formatFrames, type GraphExportJsonLd, type GraphExportRows } from '@autologger/contract';
import { type Actor, executeOp, HTTP_STATUS, toRpcError } from '@nrvo/kernel-pg';
import { Hono } from 'hono';

type Env = { Variables: { actor: Actor | null } };

// Text that a spreadsheet would read as a formula (=, +, -, @, tab, CR at the start) gets a
// leading apostrophe, so an exported message can't run as a formula when the file is opened in
// Excel or Sheets. events.importCsv strips it again (`unguardCsvCell`).
export const csvCell = (v: unknown) => {
  let s = v === null || v === undefined ? '' : String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const safeName = (s: string) =>
  s
    .replace(/[^\w\- ]+/g, '')
    .trim()
    .replace(/\s+/g, '_') || 'session';

function srtTime(sec: number): string {
  const ms = Math.round(sec * 1000);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
}

export const exportRoutes = new Hono<Env>();

// Knowledge-graph files of a whole show (graph.export, every page of rows): for graph databases,
// vector indexes and agents that load the graph instead of querying it over MCP.
const SHOW_GRAPH_FILES = {
  'graph.jsonld': { section: 'all', type: 'application/ld+json' },
  'graph.jsonl': { section: 'all', type: 'application/x-ndjson' },
  'moments.jsonl': { section: 'moments', type: 'application/x-ndjson' },
  'chunks.jsonl': { section: 'chunks', type: 'application/x-ndjson' },
} as const;

exportRoutes.get('/api/shows/:showId/export/:format', async (c) => {
  const actor = c.get('actor');
  if (!actor)
    return c.json(
      { ok: false, error: { code: 'unauthenticated', message: 'Sign in first.' } },
      401,
    );
  const showId = c.req.param('showId');
  const format = c.req.param('format');
  const file = Object.hasOwn(SHOW_GRAPH_FILES, format)
    ? SHOW_GRAPH_FILES[format as keyof typeof SHOW_GRAPH_FILES]
    : undefined;
  if (!file)
    return c.json(
      { ok: false, error: { code: 'not_found', message: 'Unknown export format.' } },
      404,
    );
  const surface = actor.via === 'mcp' ? 'mcp' : 'web';
  try {
    const show = await executeOp('shows.get', { showId }, actor, surface);
    const headers = {
      'Content-Type': `${file.type}; charset=utf-8`,
      'Content-Disposition': `attachment; filename="${safeName(show.name)}.${format}"`,
    };
    // One call builds the graph once, in one transaction, so the file is a consistent snapshot.
    const out: GraphExportRows | GraphExportJsonLd = await executeOp(
      'graph.export',
      format === 'graph.jsonld'
        ? { showId, format: 'jsonld' }
        : { showId, format: 'jsonl', section: file.section, limit: 1000000 },
      actor,
      surface,
    );
    if (out.format === 'jsonld') return c.body(JSON.stringify(out.document), 200, headers);
    const body = out.rows.map((row) => `${JSON.stringify(row)}\n`).join('');
    return c.body(body, 200, headers);
  } catch (e) {
    const error = toRpcError(e);
    return c.json({ ok: false, error }, HTTP_STATUS[error.code]);
  }
});

exportRoutes.get('/api/sessions/:sessionId/export/:format', async (c) => {
  const actor = c.get('actor');
  if (!actor)
    return c.json(
      { ok: false, error: { code: 'unauthenticated', message: 'Sign in first.' } },
      401,
    );
  const sessionId = c.req.param('sessionId');
  const format = c.req.param('format');
  // Agents' bearer tokens get the MCP surface; exports ask for full records (compact: false),
  // which MCP callers otherwise don't get by default.
  const surface = actor.via === 'mcp' ? 'mcp' : 'web';
  try {
    const session = await executeOp('sessions.get', { sessionId }, actor, surface);
    const base = safeName(session.title);
    const send = (body: string, type: string, ext: string) =>
      c.body(body, 200, {
        'Content-Type': `${type}; charset=utf-8`,
        'Content-Disposition': `attachment; filename="${base}.${ext}"`,
      });

    if (format === 'events.csv' || format === 'events.jsonl') {
      const events = await executeOp(
        'events.list',
        { sessionId, compact: false as const },
        actor,
        surface,
      );
      if (format === 'events.jsonl')
        return send(
          events.map((e) => JSON.stringify(e)).join('\n'),
          'application/x-ndjson',
          'events.jsonl',
        );
      const header = [
        'timecode',
        'category',
        'message',
        'value',
        'take',
        'source',
        'wall_time',
        'logged_by',
      ];
      const lines = events.map((e) =>
        [
          e.timecodeFrames === null ? '' : formatFrames(e.timecodeFrames, session.frameRate),
          e.category,
          e.message,
          e.value,
          e.take,
          e.source,
          e.wallTime,
          e.createdBy?.name,
        ]
          .map(csvCell)
          .join(','),
      );
      return send([header.join(','), ...lines].join('\n'), 'text/csv', 'events.csv');
    }
    if (format === 'transcript.txt') {
      // transcript.text pages stop at maxChars: read on from nextFromSec to the end.
      const pages: string[] = [];
      let fromSec: number | undefined;
      for (;;) {
        const page = await executeOp(
          'transcript.text',
          { sessionId, fromSec, maxChars: 500_000 },
          actor,
          surface,
        );
        if (page.text) pages.push(page.text);
        if (page.nextFromSec === null || page.nextFromSec === fromSec) break;
        fromSec = page.nextFromSec;
      }
      return send(pages.join('\n'), 'text/plain', 'transcript.txt');
    }
    if (format === 'transcript.srt') {
      const segs = await executeOp('transcript.get', { sessionId }, actor, surface);
      const body = segs
        .map(
          (s, i) =>
            `${i + 1}\n${srtTime(s.startSec)} --> ${srtTime(s.endSec)}\n${s.speaker ? `${s.speaker}: ` : ''}${s.text}\n`,
        )
        .join('\n');
      return send(body, 'application/x-subrip', 'srt');
    }
    if (format === 'topics.csv') {
      const topics = await executeOp(
        'topics.list',
        { sessionId, compact: false as const },
        actor,
        surface,
      );
      const lines = topics.map((t) =>
        [t.startSec.toFixed(1), t.durationSec.toFixed(1), t.level, t.title, t.summary]
          .map(csvCell)
          .join(','),
      );
      return send(
        ['start_sec,duration_sec,level,title,summary', ...lines].join('\n'),
        'text/csv',
        'topics.csv',
      );
    }
    return c.json(
      { ok: false, error: { code: 'not_found', message: 'Unknown export format.' } },
      404,
    );
  } catch (e) {
    const error = toRpcError(e);
    return c.json({ ok: false, error }, HTTP_STATUS[error.code]);
  }
});
