// Types for checking this package on its own (`tsc -p packages/knowledge`): the kernel's Register
// as if the knowledge module were the whole variant, with the Study extension ops (ops/study.ts)
// registered too, and wiki.search (ops/search.ts). Nothing imports this file, so a variant's program (which augments Register
// with every module's ops) never sees it.

import type {
  KnowledgeCompactOpOutputs,
  KnowledgeOpOutputs,
  knowledgeOpInputs,
  StudyKnowledgeOpOutputs,
  studyKnowledgeOpInputs,
  WikiSearchOpOutputs,
  wikiSearchOpInputs,
} from './contract/ops.ts';

declare module '@nrvo/kernel-pg' {
  interface Register {
    inputs: typeof knowledgeOpInputs & typeof studyKnowledgeOpInputs & typeof wikiSearchOpInputs;
    outputs: KnowledgeOpOutputs & StudyKnowledgeOpOutputs & WikiSearchOpOutputs;
    compactOutputs: KnowledgeCompactOpOutputs;
  }
  interface Names {
    changeEntity: 'wiki_page' | 'wiki_gate_result' | 'wiki_approval';
  }
}
