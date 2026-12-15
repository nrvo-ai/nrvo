// The ops this Worker ports are Postgres Study's: same kind, surfaces, description and input, op
// by op, against the snapshot scripts/postgres-catalog.mjs takes of Postgres Study's catalog.

import { listOps } from '@nrvo/kernel';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import postgres from './__snapshots__/postgres-catalog.json' with { type: 'json' };
import { workerOpInputs } from './kernel.ts';
import './ops/index.ts';

/**
 * The one op whose description differs, and why: a page id names the object it lives in, so a
 * page moved to another wiki gets a new id there (Postgres keeps it).
 */
const DESCRIBED_DIFFERENTLY: Record<string, (postgres: string) => string> = {
  'wiki.move': (d) =>
    d.replace(
      'keeping its id, body, aliases and revision history',
      'keeping its body, aliases and revision history; the moved page gets a new pageId, returned in the result',
    ),
};

describe('catalog', () => {
  it('ported ops match Postgres Study', () => {
    const ops = new Map(listOps().map((op) => [op.name as string, op]));
    const inputs = workerOpInputs as Record<string, z.ZodType>;
    for (const want of postgres) {
      const op = ops.get(want.name);
      expect(op, want.name).toBeDefined();
      expect(
        {
          name: want.name,
          kind: op!.kind,
          surfaces: [...op!.surfaces],
          description: op!.description,
          input: z.toJSONSchema(inputs[want.name]!, { io: 'input' }),
        },
        want.name,
      ).toEqual({
        ...want,
        description: DESCRIBED_DIFFERENTLY[want.name]?.(want.description) ?? want.description,
      });
    }
  });

  it('a differing description still differs from Postgres (the exception is needed)', () => {
    for (const name of Object.keys(DESCRIBED_DIFFERENTLY)) {
      const want = postgres.find((o) => o.name === name)!;
      expect(DESCRIBED_DIFFERENTLY[name]!(want.description), name).not.toBe(want.description);
    }
  });

  it('every op it runs is ported or internal', () => {
    const ported = new Set(postgres.map((o) => o.name));
    const extra = listOps()
      .filter((op) => !op.surfaces.every((s) => s === 'internal'))
      .map((op) => op.name)
      .filter((n) => !ported.has(n));
    expect(extra).toEqual([]);
  });
});
