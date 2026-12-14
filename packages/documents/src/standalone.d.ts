// Types for checking this package on its own (`tsc -p packages/documents`): the kernel's
// Register as if the documents module were the whole variant. Nothing imports this file, so a
// variant's program (which augments Register with every module's ops) never sees it.

import type { DocumentOpOutputs, documentOpInputs } from './contract/ops.ts';

declare module '@nrvo/kernel-pg' {
  interface Register {
    inputs: typeof documentOpInputs;
    outputs: DocumentOpOutputs;
  }
  interface Names {
    changeEntity: 'document' | 'document_triage' | 'doc_source';
    jobKind: 'doc_fetch' | 'doc_extract' | 'feed_poll';
  }
}
