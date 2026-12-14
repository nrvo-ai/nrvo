// Factory as a kernel variant: its types (op inputs and outputs, database, change entities, job
// kinds) and the hooks it gives the kernel at startup. Mirrors apps/study/server/src/kernel.ts.

import { configureKernel } from '@nrvo/kernel-pg';
import type { Sql } from 'postgres';
import {
  type FactoryCompactOpOutputs,
  type FactoryOpOutputs,
  factoryOpInputs,
} from './contract.ts';
import type { Db } from './db.ts';

/** Background job kinds (handlers in worker.ts). */
export const JOB_KINDS = ['github_event', 'pr_check'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export type ChangeEntity = 'card' | 'orchestrator' | 'lead' | 'message' | 'installation';

/** Realtime messages: the web app refetches on these. */
export type FactoryBusMessage = { type: 'invalidate'; entity: string; id?: string };

declare module '@nrvo/kernel-pg' {
  interface Names {
    changeEntity: ChangeEntity;
    jobKind: JobKind;
  }
  interface Register {
    inputs: typeof factoryOpInputs;
    outputs: FactoryOpOutputs;
    compactOutputs: FactoryCompactOpOutputs;
    db: Db;
    busMessage: FactoryBusMessage;
    device: { id: string };
  }
}

/** Called once by db.ts when the database client exists. */
export function setupKernel(db: Db, sqlClient: Sql): void {
  configureKernel({ db, sqlClient, opInputs: factoryOpInputs });
}
