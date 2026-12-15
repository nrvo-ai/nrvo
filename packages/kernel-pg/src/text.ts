// Generic text matching shared by modules: normalized word tokens, word-level edit distance and
// a token diff (patience anchors, LCS for small gaps, Myers for long lists). Transcripts uses it
// to re-anchor edits onto new runs; documents uses it to re-anchor quotes onto new snapshots and
// to diff snapshots. No nouns, no database.

/** Lowercase word tokens without punctuation: what fingerprints and comparisons use. */
export function normTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/[^\p{L}\p{N}'’]+/gu, '').replace(/^['’]+|['’]+$/g, ''))
    .filter(Boolean);
}

export const tokens = (text: string) => text.split(/\s+/).filter(Boolean);

/** Word-level edit distance of two token lists over the longer length (0 equal … 1 disjoint). */
export function distance(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0 || b.length === 0) return 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++)
      cur[j] = Math.min(
        prev[j]! + 1,
        cur[j - 1]! + 1,
        prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    prev = cur;
  }
  return prev[b.length]! / Math.max(a.length, b.length);
}

export interface Hunk {
  /** Removed words: [i0, i1) of the old list (i0 === i1 for an insertion before i0). */
  i0: number;
  i1: number;
  /** Tokens put in their place. */
  added: string[];
}

/** Longest common subsequence hunks of two short lists; null when too big to align. */
function lcsHunks(a: string[], b: string[], offA: number, offB: number): [number, number][] | null {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return [];
  if (n * m > 250_000) return myersPairs(a, b, offA, offB);
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i]![j] =
        a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const pairs: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([i + offA, j + offB]);
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) i++;
    else j++;
  }
  return pairs;
}

/** Myers' O((N+M)·D) diff for long lists with few differences; null past MYERS_MAX_D edits. */
const MYERS_MAX_D = 3000;
function myersPairs(
  a: string[],
  b: string[],
  offA: number,
  offB: number,
): [number, number][] | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const off = max;
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(max, MYERS_MAX_D); d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!)
          ? v[off + k + 1]!
          : v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found >= 0) break;
  }
  if (found < 0) return null;
  // Walk back through the saved V arrays (trace[d] holds k in [-d-1, d+1]).
  const pairs: [number, number][] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const tv = trace[d]!;
    const at = (k: number) => tv[k + d + 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      pairs.push([x + offA, y + offB]);
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    pairs.push([x + offA, y + offB]);
  }
  return pairs.reverse();
}

/**
 * Matched index pairs of two token lists: patience diff (unique common keys as anchors, then
 * recursion into the gaps), with an LCS for small gaps. Linear-ish on long, mostly-equal lists.
 */
function matchPairs(a: string[], b: string[], offA = 0, offB = 0): [number, number][] {
  // Equal prefix and suffix first.
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  const out: [number, number][] = [];
  for (let i = 0; i < p; i++) out.push([offA + i, offB + i]);
  const ma = a.slice(p, a.length - q);
  const mb = b.slice(p, b.length - q);
  if (ma.length && mb.length) {
    const count = (xs: string[]) => {
      const c = new Map<string, number>();
      for (const [i, x] of xs.entries()) c.set(x, c.has(x) ? -1 : i);
      return c;
    };
    const ua = count(ma);
    const ub = count(mb);
    const anchors: [number, number][] = [];
    for (const [k, i] of ua) {
      const j = ub.get(k);
      if (i >= 0 && j !== undefined && j >= 0) anchors.push([i, j]);
    }
    anchors.sort((x, y) => x[0] - y[0]);
    // Longest increasing subsequence on j.
    const tails: number[] = [];
    const prevIdx: number[] = [];
    for (const [n, [, j]] of anchors.entries()) {
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (anchors[tails[m]!]![1] < j) lo = m + 1;
        else hi = m;
      }
      prevIdx[n] = lo > 0 ? tails[lo - 1]! : -1;
      tails[lo] = n;
    }
    const chain: [number, number][] = [];
    for (let n = tails.length ? tails[tails.length - 1]! : -1; n >= 0; n = prevIdx[n]!)
      chain.unshift(anchors[n]!);
    if (chain.length === 0) {
      const pairs = lcsHunks(ma, mb, offA + p, offB + p);
      if (pairs) out.push(...pairs);
    } else {
      let ai = 0;
      let bj = 0;
      for (const [i, j] of chain) {
        out.push(...matchPairs(ma.slice(ai, i), mb.slice(bj, j), offA + p + ai, offB + p + bj));
        out.push([offA + p + i, offB + p + j]);
        ai = i + 1;
        bj = j + 1;
      }
      out.push(...matchPairs(ma.slice(ai), mb.slice(bj), offA + p + ai, offB + p + bj));
    }
  }
  for (let i = 0; i < q; i++) out.push([offA + a.length - q + i, offB + b.length - q + i]);
  return out;
}

/** The changes turning token list `a` into `b`, as hunks over `a`. */
export function diffTokens(a: string[], b: string[]): Hunk[] {
  const pairs = matchPairs(a, b);
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  for (const [pi, pj] of [...pairs, [a.length, b.length] as [number, number]]) {
    if (pi > i || pj > j) hunks.push({ i0: i, i1: pi, added: b.slice(j, pj) });
    i = pi + 1;
    j = pj + 1;
  }
  return hunks;
}
