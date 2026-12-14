// Types for checking this package on its own (`tsc -p packages/transcripts`): the kernel's
// Register as if the transcripts module were the whole variant. Nothing imports this file, so a
// variant's program (which augments Register with every module's ops) never sees it.

import type {
  TranscriptCompactOpOutputs,
  TranscriptOpOutputs,
  transcriptOpInputs,
} from './contract/ops.ts';

declare module '@nrvo/kernel-pg' {
  interface Register {
    inputs: typeof transcriptOpInputs;
    outputs: TranscriptOpOutputs;
    compactOutputs: TranscriptCompactOpOutputs;
  }
  interface Names {
    changeEntity:
      | 'transcript_edit'
      | 'session_speaker'
      | 'speaker_voiceprint'
      | 'stt_run'
      | 'transcript_segment'
      | 'show_transcription';
  }
}
