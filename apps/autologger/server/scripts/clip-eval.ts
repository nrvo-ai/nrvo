// Clip eval: how often AutoLogger's clip candidates (moments.highlights) contain the moments a
// show's editors cut into YouTube Shorts. Docs: apps/autologger/docs/developers/clip-eval.md.
//
//   node scripts/clip-eval.ts fetch --channel https://www.youtube.com/@Channel --since 2025-09-01 \
//     --dir ~/evals/shorts [--cookies cookies.txt]
//   AUTOLOGGER_TOKEN=alp_… node scripts/clip-eval.ts match --dir ~/evals/shorts --show <showId> \
//     --out ~/evals/shorts.jsonl
//   AUTOLOGGER_TOKEN=alp_… node scripts/clip-eval.ts score --shorts ~/evals/shorts.jsonl \
//     --out ~/evals/clip-out [--baseline b.json] [--write-baseline b.json] [--max-drop 0.03]
//
// fetch lists the channel's Shorts and saves each one's metadata and English captions (yt-dlp on
// PATH). match aligns them with the show's episode transcripts (transcript.get over the HTTP RPC)
// and writes the test set: one line per Short found in an episode. score asks moments.highlights
// for each episode's candidates and reports recall@k against random ranges of the same lengths.
// Exit 1 when recall@10 of a system falls more than --max-drop below the baseline; 2 on bad input.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { indexEpisodes, matchClip, normWord, type TimedWords } from './clip-eval/match.ts';

const KS = [3, 5, 10, 20] as const;
const SYSTEMS = ['highlights', 'highlights+wiki'] as const;
const RANDOM_RUNS = 200;
/** Shorts older than the cutoff this many times in a row end the listing (it runs newest first). */
const OLD_IN_A_ROW = 20;

const [command, ...rest] = process.argv.slice(2);
const { values: args } = parseArgs({
  args: rest,
  options: {
    url: { type: 'string', default: process.env.AUTOLOGGER_URL ?? 'http://localhost:5173' },
    channel: { type: 'string' },
    since: { type: 'string' },
    dir: { type: 'string' },
    cookies: { type: 'string' },
    show: { type: 'string' },
    shorts: { type: 'string' },
    out: { type: 'string' },
    baseline: { type: 'string' },
    'write-baseline': { type: 'string' },
    'max-drop': { type: 'string', default: '0.03' },
    tolerance: { type: 'string', default: '5' },
    refresh: { type: 'boolean', default: false },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

const base = args.url.replace(/\/$/, '');
async function rpc<T>(op: string, input: unknown): Promise<T> {
  const token = process.env.AUTOLOGGER_TOKEN;
  if (!token) fail('Set AUTOLOGGER_TOKEN (a personal access token, alp_…) to call the server.');
  const res = await fetch(`${base}/api/rpc/${op}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(input),
  }).catch((e: Error) => fail(`${op}: ${base} unreachable (${e.cause ?? e.message})`));
  const body = (await res.json().catch(() => null)) as {
    ok: boolean;
    data?: T;
    error?: { code: string; message: string };
  } | null;
  if (!body?.ok) fail(`${op}: ${body?.error?.code ?? res.status} ${body?.error?.message ?? ''}`);
  return body.data as T;
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

// ── fetch ─────────────────────────────────────────────────────────────────────

function ytDlp(extra: string[]): string {
  const cookies = args.cookies ? ['--cookies', args.cookies] : [];
  return execFileSync('yt-dlp', ['--js-runtimes', 'node', ...cookies, ...extra], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

async function fetchShorts() {
  if (!args.channel || !args.dir || !args.since)
    fail('fetch needs --channel <url>, --since YYYY-MM-DD and --dir <folder>');
  const since = args.since.replaceAll('-', '');
  mkdirSync(args.dir, { recursive: true });
  const ids = ytDlp([
    '--flat-playlist',
    '--print',
    '%(id)s',
    `${args.channel.replace(/\/$/, '')}/shorts`,
  ])
    .split('\n')
    .filter(Boolean);
  console.log(`${ids.length} Shorts on the channel; fetching back to ${args.since}`);
  let old = 0;
  let fetched = 0;
  const failed: string[] = [];
  for (const id of ids) {
    const info = join(args.dir, `${id}.info.json`);
    if (!existsSync(info)) {
      try {
        ytDlp([
          '--skip-download',
          '--write-auto-subs',
          '--sub-langs',
          'en',
          '--sub-format',
          'json3',
          '--write-info-json',
          '-o',
          join(args.dir, '%(id)s.%(ext)s'),
          `https://www.youtube.com/shorts/${id}`,
        ]);
        fetched++;
      } catch (e) {
        // Age-restricted or private Shorts need --cookies; they are left out, not guessed.
        failed.push(
          `${id}: ${
            String((e as { stderr?: string }).stderr ?? e)
              .split('\n')
              .find((l) => l.startsWith('ERROR')) ?? 'failed'
          }`,
        );
        continue;
      }
    }
    const date = readJson<{ upload_date?: string }>(info).upload_date ?? '';
    old = date && date < since ? old + 1 : 0;
    if (old >= OLD_IN_A_ROW) break;
  }
  console.log(
    `fetched ${fetched} new; ${failed.length} failed${failed.length ? `:\n  ${failed.join('\n  ')}` : ''}`,
  );
}

// ── match ─────────────────────────────────────────────────────────────────────

interface Session {
  id: string;
  episode: string;
  episodeDate: string | null;
  audioSeconds: number;
}
interface ShortLine {
  id: string;
  title: string;
  uploadDate: string;
  views: number | null;
  durationSec: number;
  cover: number;
  daysAfterEpisode: number | null;
  showId: string;
  episode: string;
  /** Where the episode's transcript ends (seconds): its length when the session has no audio length. */
  episodeSec: number;
  ranges: { startSec: number; endSec: number }[];
}

function captionWords(path: string): string[] {
  const data = readJson<{ events?: { segs?: { utf8?: string }[] }[] }>(path);
  return (data.events ?? []).flatMap((ev) =>
    (ev.segs ?? []).flatMap((s) => (s.utf8 ?? '').split(/\s+/).filter(Boolean)),
  );
}

async function matchShorts() {
  if (!args.dir || !args.show || !args.out)
    fail('match needs --dir <fetched Shorts>, --show <showId> and --out <shorts.jsonl>');
  const sessions = (
    await rpc<Session[]>('sessions.list', { showId: args.show, includeArchived: true, limit: 500 })
  ).filter((s) => s.episode);
  const cacheDir = join(args.dir, '.transcripts');
  mkdirSync(cacheDir, { recursive: true });
  const episodes: TimedWords[] = [];
  for (const s of sessions) {
    const cached = join(cacheDir, `${s.id}.json`);
    let ep: TimedWords;
    if (!args.refresh && existsSync(cached)) ep = readJson<TimedWords>(cached);
    else {
      const turns = await rpc<{ words: { w: string; s: number; e: number }[] }[]>(
        'transcript.get',
        { sessionId: s.id },
      );
      ep = { sessionId: s.id, words: [], starts: [], ends: [] };
      for (const t of turns)
        for (const w of t.words) {
          const n = normWord(w.w);
          if (!n) continue;
          ep.words.push(n);
          ep.starts.push(w.s);
          ep.ends.push(w.e);
        }
      writeFileSync(cached, JSON.stringify(ep));
    }
    episodes.push(ep);
  }
  const idx = indexEpisodes(episodes);
  const bySession = new Map(sessions.map((s) => [s.id, s]));
  const counts = { matched: 0, unmatched: 0, noCaptions: 0, promos: 0 };
  const lines: string[] = [];
  for (const f of readdirSync(args.dir)
    .filter((f) => f.endsWith('.info.json'))
    .sort()) {
    const id = f.slice(0, -'.info.json'.length);
    const info = readJson<{
      title: string;
      upload_date: string;
      view_count?: number;
      duration: number;
    }>(join(args.dir, f));
    const subs = join(args.dir, `${id}.en.json3`);
    if (!existsSync(subs)) {
      counts.noCaptions++;
      continue;
    }
    const m = matchClip(idx, captionWords(subs));
    if (!m) {
      counts.unmatched++;
      continue;
    }
    const s = bySession.get(m.sessionId)!;
    const up = `${info.upload_date.slice(0, 4)}-${info.upload_date.slice(4, 6)}-${info.upload_date.slice(6, 8)}`;
    const days = s.episodeDate
      ? Math.round((Date.parse(up) - Date.parse(s.episodeDate)) / 86_400_000)
      : null;
    // Posted before the episode: a promo the hosts played on the show, not a cut from it.
    if (days !== null && days < 0) {
      counts.promos++;
      continue;
    }
    counts.matched++;
    const line: ShortLine = {
      id,
      title: info.title,
      uploadDate: up,
      views: info.view_count ?? null,
      durationSec: info.duration,
      cover: m.cover,
      daysAfterEpisode: days,
      showId: args.show,
      episode: s.episode,
      episodeSec: Math.round(
        Math.max(0, ...(episodes.find((e) => e.sessionId === s.id)?.ends ?? [0])),
      ),
      ranges: m.ranges,
    };
    lines.push(JSON.stringify(line));
  }
  writeFileSync(args.out, `${lines.join('\n')}\n`);
  console.log(
    `${counts.matched} Shorts matched in ${new Set(lines.map((l) => (JSON.parse(l) as ShortLine).episode)).size} episodes; ` +
      `${counts.unmatched} from no episode of the show, ${counts.noCaptions} without captions, ` +
      `${counts.promos} posted before their episode (promos, left out) → ${args.out}`,
  );
}

// ── score ─────────────────────────────────────────────────────────────────────

type Range = [number, number];

/** A seeded generator, so random baselines repeat. */
function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function scoreShorts() {
  if (!args.shorts || !args.out) fail('score needs --shorts <shorts.jsonl> and --out <folder>');
  const tolerance = Number(args.tolerance);
  const maxDrop = Number(args['max-drop']);
  const shorts = readFileSync(args.shorts, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as ShortLine);
  if (!shorts.length) fail('no Shorts in the set');
  mkdirSync(args.out, { recursive: true });
  const cachePath = join(args.out, 'cache.json');
  const cache: Record<string, Range[]> =
    !args.refresh && existsSync(cachePath) ? readJson(cachePath) : {};

  // Episode → session, per show.
  const episodes = new Map<string, { sessionId: string; length: number }>();
  for (const showId of new Set(shorts.map((s) => s.showId)))
    for (const s of await rpc<Session[]>('sessions.list', {
      showId,
      includeArchived: true,
      limit: 500,
    }))
      if (s.episode)
        episodes.set(`${showId}/${s.episode}`, { sessionId: s.id, length: s.audioSeconds });
  const perEpisode = new Map<string, ShortLine[]>();
  for (const s of shorts) {
    const key = `${s.showId}/${s.episode}`;
    const ep = episodes.get(key);
    if (!ep) fail(`${s.id}: no episode ${s.episode} in show ${s.showId}`);
    // Sessions imported without audio report length 0: random placement needs the real length.
    ep.length = Math.max(ep.length, s.episodeSec ?? 0);
    if (!(ep.length > 0)) fail(`${s.id}: episode ${s.episode} has no length (re-run match)`);
    perEpisode.set(key, [...(perEpisode.get(key) ?? []), s]);
  }

  const proposals: Record<string, Map<string, Range[]>> = {};
  for (const system of SYSTEMS) {
    proposals[system] = new Map();
    for (const key of perEpisode.keys()) {
      const { sessionId } = episodes.get(key)!;
      const ck = `${base} ${system} ${sessionId}`;
      if (!cache[ck]) {
        const out = await rpc<{
          sessions: { highlights: { startSec: number; endSec: number }[] }[];
        }>('moments.highlights', {
          sessionId,
          limit: Math.max(...KS),
          wiki: system === 'highlights+wiki',
        });
        cache[ck] = (out.sessions[0]?.highlights ?? []).map((h) => [h.startSec, h.endSec]);
      }
      proposals[system].set(key, cache[ck]);
    }
  }
  writeFileSync(cachePath, JSON.stringify(cache));

  const hits = (top: Range[], s: ShortLine) =>
    top.some(([a, b]) =>
      s.ranges.some((r) => a <= r.endSec + tolerance && r.startSec <= b + tolerance),
    );
  /** recall@k, view-weighted recall@k and minutes the top k cover per episode. */
  const score = (props: Map<string, Range[]>) =>
    Object.fromEntries(
      KS.flatMap((k) => {
        let found = 0;
        let views = 0;
        let viewsFound = 0;
        let covered = 0;
        for (const [key, list] of perEpisode) {
          const top = (props.get(key) ?? []).slice(0, k);
          covered += top.reduce((a, [x, y]) => a + y - x, 0);
          for (const s of list) {
            const hit = hits(top, s);
            found += Number(hit);
            views += s.views ?? 0;
            viewsFound += hit ? (s.views ?? 0) : 0;
          }
        }
        return [
          [`recall@${k}`, found / shorts.length],
          [`viewRecall@${k}`, views ? viewsFound / views : 0],
          [`minutes@${k}`, covered / perEpisode.size / 60],
        ];
      }),
    );
  const randomScore = (props: Map<string, Range[]>) => {
    const sum: Record<string, number> = {};
    for (let i = 0; i < RANDOM_RUNS; i++) {
      const rnd = mulberry32(i + 1);
      const moved = new Map<string, Range[]>();
      for (const [key, list] of props) {
        const L = episodes.get(key)!.length;
        moved.set(
          key,
          list.map(([a, b]) => {
            const x = rnd() * Math.max(0, L - (b - a));
            return [x, x + b - a];
          }),
        );
      }
      for (const [m, v] of Object.entries(score(moved))) sum[m] = (sum[m] ?? 0) + v / RANDOM_RUNS;
    }
    return sum;
  };
  const round = (x: number) => Math.round(x * 1000) / 1000;
  const totals: Record<string, Record<string, number>> = {};
  for (const system of SYSTEMS) {
    totals[system] = Object.fromEntries(
      Object.entries(score(proposals[system]!)).map(([m, v]) => [m, round(v)]),
    );
    totals[`${system} (random)`] = Object.fromEntries(
      Object.entries(randomScore(proposals[system]!)).map(([m, v]) => [m, round(v)]),
    );
  }

  console.log(
    `${shorts.length} Shorts in ${perEpisode.size} episodes · ${base} · tolerance ${tolerance} s`,
  );
  const cols = KS.flatMap((k) => [`recall@${k}`, `viewRecall@${k}`, `minutes@${k}`]);
  console.log(['system'.padEnd(26), ...cols.map((c) => c.padStart(14))].join(''));
  for (const [name, t] of Object.entries(totals))
    console.log(
      [
        name.padEnd(26),
        ...cols.map((c) => t[c]!.toFixed(c.startsWith('minutes') ? 1 : 3).padStart(14)),
      ].join(''),
    );

  const shortSet = createHash('sha1')
    .update(JSON.stringify(shorts.map((s) => [s.id, s.showId, s.episode, s.ranges])))
    .digest('hex')
    .slice(0, 12);
  writeFileSync(
    join(args.out, 'report.json'),
    JSON.stringify(
      {
        at: new Date().toISOString(),
        url: base,
        shorts: shorts.length,
        shortSet,
        tolerance,
        systems: totals,
      },
      null,
      1,
    ),
  );
  if (args['write-baseline']) {
    writeFileSync(
      args['write-baseline'],
      `${JSON.stringify({ shorts: shorts.length, shortSet, tolerance, systems: totals }, null, 1)}\n`,
    );
    console.log(`baseline written to ${args['write-baseline']}`);
  }
  if (args.baseline) {
    const b = readJson<{
      shortSet?: string;
      tolerance?: number;
      systems: Record<string, Record<string, number>>;
    }>(args.baseline);
    if (b.shortSet !== shortSet || b.tolerance !== tolerance)
      fail(`The baseline is for another set or tolerance (${b.shortSet}, ${b.tolerance} s).`);
    const drops = SYSTEMS.filter(
      (s) => (totals[s]!['recall@10'] ?? 0) < (b.systems[s]?.['recall@10'] ?? 0) - maxDrop,
    ).map((s) => `${s} recall@10: ${b.systems[s]!['recall@10']} → ${totals[s]!['recall@10']}`);
    if (drops.length) {
      console.error(
        `recall@10 dropped more than ${maxDrop} below the baseline:\n  ${drops.join('\n  ')}`,
      );
      process.exit(1);
    }
    console.log('recall@10 within the baseline');
  }
}

if (command === 'fetch') await fetchShorts();
else if (command === 'match') await matchShorts();
else if (command === 'score') await scoreShorts();
else fail('usage: clip-eval.ts fetch | match | score (see the header of this file)');
