// The transcript.* ops. Registered when the variant imports `@nrvo/transcripts/ops/transcript`
// (AutoLogger); the definitions are in ../transcriptOps.ts, in this order (the MCP tool order).

import { defineOp } from '@nrvo/kernel-pg';
import {
  transcriptEditOp,
  transcriptFindOp,
  transcriptForgetVoiceOp,
  transcriptGetOp,
  transcriptImportOp,
  transcriptPromoteOp,
  transcriptReplaceOp,
  transcriptReviewOp,
  transcriptRunsOp,
  transcriptSetActiveRunOp,
  transcriptTextOp,
  transcriptVoicesOp,
} from '../transcriptOps.ts';

defineOp(transcriptGetOp);
defineOp(transcriptTextOp);
defineOp(transcriptFindOp);
defineOp(transcriptReplaceOp);
defineOp(transcriptEditOp);
defineOp(transcriptReviewOp);
defineOp(transcriptVoicesOp);
defineOp(transcriptForgetVoiceOp);
defineOp(transcriptRunsOp);
defineOp(transcriptSetActiveRunOp);
defineOp(transcriptPromoteOp);
defineOp(transcriptImportOp);
