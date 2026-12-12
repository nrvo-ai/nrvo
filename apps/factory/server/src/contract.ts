// Factory's op inputs and outputs. Web-safe: zod and types only. Later tasks add the board's ops;
// `me.get` keeps the registry's key type a real union until they do.

import { z } from 'zod';

export const factoryOpInputs = {
  'me.get': z.object({}),
};

export interface FactoryOpOutputs {
  'me.get': {
    user: { id: string; email: string; name: string; isSuperadmin: boolean; status: string };
  };
}
export type FactoryCompactOpOutputs = Record<never, never>;
export type FactoryOpName = keyof typeof factoryOpInputs;
