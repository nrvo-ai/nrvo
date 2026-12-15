import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clean, featureName } from '../scripts/lib/orchestrator-text.mjs';

const VALID = /^[a-z0-9][a-z0-9-]{0,40}$/;

test('featureName turns a card title into a lead feature name', () => {
  assert.equal(featureName('Add login page!', 'c1'), 'add-login-page');
  assert.equal(featureName('  --Fix   the BUG--  ', 'c1'), 'fix-the-bug');
  assert.equal(featureName('Ünïcode only ✨', 'c1'), 'n-code-only');
});

test('featureName cuts long titles at a dash within 41 characters', () => {
  const name = featureName(
    'make the session page load faster for very long transcripts today',
    'c1',
  );
  assert.equal(name, 'make-the-session-page-load-faster-for');
  assert.ok(name.length <= 41 && !name.endsWith('-'));
  assert.equal(featureName('a'.repeat(50), 'c1'), 'a'.repeat(41));
});

test('featureName falls back to the card id', () => {
  assert.equal(featureName('!!!', 'card_AbCdEf123456'), 'card-123456');
  assert.equal(featureName('', 'card_AbCdEfXYZ789'), 'card-xyz789');
});

test('featureName always gives a valid name', () => {
  for (const t of ['x', '9 lives', '---', 'A'.repeat(100), 'émoji 🎉 test', 'a-'.repeat(30)]) {
    assert.match(featureName(t, 'card_000000abcdef'), VALID, t);
  }
});

test('clean removes control characters', () => {
  assert.equal(clean('a\x1b[31mb\nc\rd\u0007e\u009bf'), 'a[31mb c def');
  assert.equal(clean('tab\there\x7f'), 'tab here');
  assert.equal(clean(42), '42');
  assert.equal(clean(undefined), 'undefined');
});

test('clean caps the length', () => {
  const out = clean('x'.repeat(500));
  assert.equal(out.length, 300);
  assert.ok(out.endsWith('…'));
});
