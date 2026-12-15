// The ops this Worker ports are Postgres Study's: same kind, surfaces, description and input, op
// by op, against the snapshot scripts/postgres-catalog.mjs takes of Postgres Study's catalog.

import { listOps } from '@nrvo/kernel';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import postgres from './__snapshots__/postgres-catalog.json' with { type: 'json' };
import { workerOpInputs } from './kernel.ts';
import './ops/index.ts';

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
      ).toEqual(want);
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
