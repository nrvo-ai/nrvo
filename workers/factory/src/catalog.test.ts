// Factory's op catalog (names, kinds, surfaces, descriptions and input schemas) is a public API:
// a refactor that moves code into a package must leave it byte-identical.

import { listOps } from '@nrvo/kernel';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { factoryOpInputs } from './contract.ts';
import './ops/index.ts';

describe('catalog', () => {
  it('factory op catalog is unchanged', async () => {
    const inputs = factoryOpInputs as Record<string, z.ZodType>;
    const catalog = listOps()
      .map((op) => ({
        name: op.name,
        kind: op.kind,
        surfaces: [...op.surfaces],
        description: op.description,
        input: inputs[op.name] ? z.toJSONSchema(inputs[op.name]!, { io: 'input' }) : null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    await expect(JSON.stringify(catalog, null, 2)).toMatchFileSnapshot(
      './__snapshots__/catalog.json',
    );
  });
});
