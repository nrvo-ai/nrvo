// The Workers copies differ from their Postgres originals only in their import lines.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const bodyOf = (rel: string) =>
  readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
    .replace(/^import [^;]*;\n/gm, '')
    .trim();

describe('Workers copies', () => {
  // anchors.ts is a copy too, but reads a snapshot's text from its parts (loadSnapshot).
  it.each([['workers/urls.ts', 'urls.ts']])('%s matches %s', (copy, orig) =>
    expect(bodyOf(copy)).toBe(bodyOf(orig)),
  );
});
