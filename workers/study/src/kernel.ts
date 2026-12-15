// Study on Workers as a kernel variant: its types (op inputs and outputs, change entities,
// realtime messages) and its op input schemas, given to the kernel once at module load. Inputs
// are Postgres Study's own (`@nrvo/study-server/contract`, pure zod): the single source until
// plan 2b moves the contract here.

import { type DocumentOpOutputs, documentOpInputs } from '@nrvo/documents/contract';
import {
  type DocumentJobOpOutputs,
  documentJobOpInputs,
} from '@nrvo/documents/workers/jobsContract';
import { useOpInputs } from '@nrvo/kernel';
import { type StudyOwnOpOutputs, studyOwnOpInputs } from '@nrvo/study-server/contract';
import { z } from 'zod';
import type { SpaceRecord } from './schema/space.ts';

/** Internal: the space half of spaces.create, run in the new space's object (SpaceObject.init). */
const spacesInit = z.object({
  id: z.string().min(1).max(64),
  teamId: z.string().min(1).max(64),
  name: z.string(),
  kind: z.enum(['topic', 'course']),
  code: z.string(),
  description: z.string(),
  topicMap: z.array(z.string()),
});

export const workerOpInputs = {
  ...studyOwnOpInputs,
  ...documentOpInputs,
  ...documentJobOpInputs,
  'spaces.init': spacesInit,
  'jobs.reap': z.object({ spaceId: z.string().min(1).max(64) }),
};

export type ChangeEntity =
  | 'space'
  | 'space_proposals'
  | 'document'
  | 'document_triage'
  | 'doc_source';

/** Realtime messages: the web app refetches on these. */
export type StudyBusMessage = { type: 'invalidate'; entity: string; id?: string };

declare module '@nrvo/kernel' {
  interface Names {
    changeEntity: ChangeEntity;
  }
  interface Register {
    inputs: typeof workerOpInputs;
    outputs: StudyOwnOpOutputs &
      DocumentOpOutputs &
      DocumentJobOpOutputs & { 'spaces.init': SpaceRecord; 'jobs.reap': { failed: number } };
    compactOutputs: Record<never, never>;
    busMessage: StudyBusMessage;
    device: { id: string };
  }
}

useOpInputs(workerOpInputs);
