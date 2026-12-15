import { describe, expect, it } from 'vitest';
import { MAX_RELAXED_WORDS, relaxedFtsQuery, toFtsQuery } from '../src/fts.ts';

const SAFE = /^(\(?"[^"]+"\)?( (AND|OR|NOT) \(?"[^"]+"\)?)*)$/;

describe('toFtsQuery', () => {
  it('ANDs words, keeps phrases, drops stop words', () =>
    expect(toFtsQuery('the prompt "cache pricing"')).toBe('"prompt" AND "cache pricing"'));

  it('turns -word into NOT and OR into OR', () =>
    expect(toFtsQuery('caching OR batching -beta')).toBe('("caching" OR "batching") NOT "beta"'));

  it.each(['NEAR(a b)', 'a*', '^start', 'col:x', '"unbalanced', '-only -excluded', '', '   '])(
    'never emits FTS5 syntax from %j',
    (q) => {
      const m = toFtsQuery(q);
      expect(m === null || SAFE.test(m)).toBe(true);
    },
  );

  it('a query with only excluded words has nothing to search for', () =>
    expect(toFtsQuery('-only -excluded')).toBeNull());
});

describe('relaxedFtsQuery', () => {
  it('ORs the words, and needs at least two', () => {
    expect(relaxedFtsQuery('prompt cache pricing')).toEqual({
      match: '"prompt" OR "cache" OR "pricing"',
      words: ['prompt', 'cache', 'pricing'],
    });
    expect(relaxedFtsQuery('pricing')).toBeNull();
    expect(relaxedFtsQuery('cache pricing -beta')?.match).toBe('("cache" OR "pricing") NOT "beta"');
  });
});

describe('relaxedFtsQuery word cap', () => {
  it('counts at most MAX_RELAXED_WORDS distinct words, the first ones', () => {
    const q = Array.from({ length: 40 }, (_, i) => `w${i}x`).join(' ');
    const r = relaxedFtsQuery(q)!;
    expect(r.words).toHaveLength(MAX_RELAXED_WORDS);
    expect(r.words[0]).toBe('w0x');
  });
});
