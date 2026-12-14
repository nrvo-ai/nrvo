// Factory as a kernel variant: its types (op inputs and outputs, change entities, realtime
// messages) and its op input schemas, given to the kernel once at module load.

import { useOpInputs } from '@nrvo/kernel';
import {
  type FactoryCompactOpOutputs,
  type FactoryOpOutputs,
  factoryOpInputs,
} from './contract.ts';

export type ChangeEntity = 'card' | 'orchestrator' | 'lead' | 'message' | 'installation';

/** Realtime messages: the web app refetches on these. */
export type FactoryBusMessage = { type: 'invalidate'; entity: string; id?: string };

declare module '@nrvo/kernel' {
  interface Names {
    changeEntity: ChangeEntity;
  }
  interface Register {
    inputs: typeof factoryOpInputs;
    outputs: FactoryOpOutputs;
    compactOutputs: FactoryCompactOpOutputs;
    busMessage: FactoryBusMessage;
    device: { id: string };
  }
}

// biome-ignore lint/correctness/useHookAtTopLevel: a kernel setter, not a React hook
useOpInputs(factoryOpInputs);
