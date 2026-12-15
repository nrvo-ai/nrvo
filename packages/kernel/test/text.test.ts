// The text helpers copied from kernel-pg: one case each, from kernel-pg's users' tests.

import { describe, expect, it } from 'vitest';
import { diffTokens, distance, normTokens } from '../src/text.ts';

describe('text helpers', () => {
  it('normTokens ignores case and punctuation', () => {
    expect(normTokens('Dr. Ng’s  "show"!')).toEqual(['dr', 'ng’s', 'show']);
  });

  it('distance is 0 for equal lists, 1 for disjoint ones, a fraction between', () => {
    expect(distance(['a', 'b'], ['a', 'b'])).toBe(0);
    expect(distance(['a'], ['b'])).toBe(1);
    expect(distance(['a', 'b', 'c', 'd'], ['a', 'b', 'c', 'x'])).toBe(0.25);
  });

  it('diffTokens finds tight hunks on long, mostly equal lists', () => {
    const a = Array.from({ length: 5000 }, (_, i) => `w${i % 97}`);
    const b = [...a];
    b[1234] = 'X';
    b.splice(4000, 2);
    const hunks = diffTokens(a, b);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]).toEqual({ i0: 1234, i1: 1235, added: ['X'] });
    const out = [...a];
    for (const h of [...hunks].reverse()) out.splice(h.i0, h.i1 - h.i0, ...h.added);
    expect(out).toEqual(b);
  });
});
