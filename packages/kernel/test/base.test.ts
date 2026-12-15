import { describe, expect, it } from 'vitest';
import { newId, notFound, sha256 } from '../src/index.ts';

describe('kernel base', () => {
  it('runs inside workerd', () => {
    expect(typeof WebSocketPair).not.toBe('undefined');
  });

  it('newId has prefix and 14 Crockford characters', () => {
    expect(newId('card')).toMatch(/^card_[0-9a-hjkmnp-tv-z]{14}$/);
  });

  it('sha256 hashes to hex', () => {
    expect(sha256('a')).toBe('ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb');
  });

  it('notFound names the thing', () => {
    const e = notFound('Card');
    expect(e.code).toBe('not_found');
    expect(e.message).toBe('Card not found.');
  });
});
