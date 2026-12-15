// The market Worker's op catalog (names, kinds, surfaces, descriptions and input schemas) is a
// public API: MCP tools and their descriptions. A change shows here as a snapshot diff.

import { listOps } from '@nrvo/kernel';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { marketOpInputs } from './kernel.ts';
import './ops/index.ts';

describe('catalog', () => {
  it('market op catalog is unchanged', async () => {
    const inputs = marketOpInputs as Record<string, z.ZodType>;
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
