// Recordings' op inputs and outputs (web-safe: zod and types). The transcript ops wrap the
// transcripts module's definitions, so their inputs are the module's with `recordingId` (and, for
// find, `spaceId`) in place of AutoLogger's `sessionId` / `showId`.

import type { UploadTarget } from '@nrvo/kernel-pg/contract';
import {
  KeyTermList,
  type TranscriptCompactOpOutputs,
  type TranscriptOpOutputs,
  type TranscriptStatus,
  transcriptOpInputs,
} from '@nrvo/transcripts/contract';
import { z } from 'zod';

const Id = z.string().min(1).max(64);
const RecordingId = Id.describe('Recording id (rec_…) from recordings_list.');
const SpaceId = Id.describe('Space id from spaces_list.');
const Quality = z
  .enum(['fast', 'accurate'])
  .describe(
    'stt quality: "fast" (default, Parakeet, about 80× real time) or "accurate" (a speech LLM, about 7× real time).',
  );

/** A module schema's fields without the ones Study renames. */
function fieldsOf<S extends z.ZodType>(schema: S) {
  return (schema as unknown as z.ZodObject).shape as S extends z.ZodObject<infer T> ? T : never;
}
const { sessionId: _t, ...textFields } = fieldsOf(transcriptOpInputs['transcript.text']);
const { sessionId: _g, ...getFields } = transcriptOpInputs['transcript.get'].shape;
const {
  sessionId: _f,
  showId: _s,
  teamId: _tm,
  ...findFields
} = fieldsOf(transcriptOpInputs['transcript.find']);
const { sessionId: _e, ...editFields } = transcriptOpInputs['transcript.edit'].shape;
const { sessionId: _r, ...reviewFields } = transcriptOpInputs['transcript.review'].shape;

export const recordingOpInputs = {
  'recordings.list': z.object({
    spaceId: SpaceId,
    status: z
      .array(z.enum(['proposed', 'approved', 'rejected']))
      .min(1)
      .optional()
      .describe('Only these statuses (default: all).'),
  }),
  'recordings.get': z.object({ recordingId: RecordingId }),
  'recordings.importYoutube': z.object({
    spaceId: SpaceId,
    url: z.url().max(2048).describe('A YouTube video URL (youtube.com/watch?v=…, youtu.be/…).'),
    title: z.string().trim().min(1).max(300).optional().describe("Default: the video's title."),
    keyTerms: KeyTermList.optional().describe(
      'Names and jargon said in the talk (speakers, products), sent to the transcriber.',
    ),
    transcribe: z.boolean().default(true),
    quality: Quality.default('fast'),
  }),
  'recordings.importPlaylist': z.object({
    spaceId: SpaceId,
    url: z.url().max(2048).describe('A YouTube playlist URL (with list=).'),
    dryRun: z.boolean().default(false),
    keyTerms: z
      .record(z.string().regex(/^[A-Za-z0-9_-]{11}$/, 'a YouTube video id'), KeyTermList)
      .refine((m) => Object.keys(m).length <= 200, { message: 'At most 200 videos.' })
      .optional(),
    transcribe: z.boolean().default(true),
    quality: Quality.default('fast'),
  }),
  'recordings.createUpload': z.object({
    spaceId: SpaceId,
    title: z.string().trim().min(1).max(300),
    fileName: z.string().trim().min(1).max(300),
    mimeType: z.string().min(3).max(100),
    sizeBytes: z
      .number()
      .int()
      .positive()
      .max(5 * 1024 ** 3),
    publishedOn: z.iso.date().optional(),
    keyTerms: KeyTermList.optional(),
  }),
  'recordings.completeUpload': z.object({
    recordingId: RecordingId,
    durationSec: z.number().min(0).max(1e6).optional(),
    transcribe: z.boolean().default(true),
    quality: Quality.default('fast'),
  }),
  'recordings.playbackUrl': z.object({ recordingId: RecordingId }),
  'recordings.retranscribe': z.object({
    recordingId: RecordingId,
    quality: Quality.default('fast'),
    keyTerms: KeyTermList.optional().describe(
      "One-off key terms for this run (default: the recording's).",
    ),
  }),
  'recordings.approve': z.object({
    recordingId: RecordingId,
    transcribe: z.boolean().default(true),
    quality: Quality.default('fast'),
  }),
  'recordings.reject': z.object({
    recordingId: RecordingId,
    note: z.string().trim().max(2000).optional(),
  }),
  'recordings.delete': z.object({ recordingId: RecordingId }),
  'recordings.transcript': z
    .object({ recordingId: RecordingId, ...textFields })
    .refine((v) => !v.ranges || (v.fromSec === undefined && v.toSec === undefined), {
      message: 'Pass ranges or fromSec/toSec, not both.',
    }),
  'recordings.transcriptTurns': z.object({ recordingId: RecordingId, ...getFields }),
  'recordings.findInTranscript': z
    .object({
      recordingId: RecordingId.optional(),
      spaceId: SpaceId.optional().describe('Instead of recordingId: every recording of a space.'),
      ...findFields,
    })
    .refine((v) => (v.recordingId === undefined) !== (v.spaceId === undefined), {
      message: 'Pass exactly one of recordingId or spaceId',
    })
    .refine(
      (v) => {
        const n = [v.pattern !== undefined, v.patterns !== undefined, v.suspect].filter(
          Boolean,
        ).length;
        return n === 1 || (n === 0 && v.speakers !== undefined);
      },
      { message: 'Pass exactly one of pattern, patterns or suspect: true (or only speakers)' },
    ),
  'recordings.editTranscript': z.object({ recordingId: RecordingId, ...editFields }),
  'recordings.reviewTranscript': z.object({ recordingId: RecordingId, ...reviewFields }),
  'recordings.forgetVoice': z.object({
    recordingId: RecordingId.describe('Any recording of the team.'),
    speaker: z.string().trim().min(1).max(80),
  }),
};

export type RecordingStatus = 'proposed' | 'approved' | 'rejected';

export interface RecordingSummary {
  id: string;
  spaceId: string;
  title: string;
  kind: 'youtube' | 'file';
  url: string | null;
  videoId: string | null;
  channel: { id: string | null; handle: string | null; name: string | null } | null;
  durationSec: number | null;
  publishedOn: string | null;
  status: RecordingStatus;
  trust: 'primary' | 'reputable' | 'community' | null;
  note: string | null;
  keyTerms: string[];
  proposedVia: string;
  transcriptStatus: TranscriptStatus;
  /** The download or transcription queued or running, if any. */
  job: { id: string; kind: string; status: string; progress: string | null } | null;
  createdAt: string;
}

export interface RecordingAudio {
  id: string;
  status: 'uploading' | 'ready' | 'transcribing' | 'transcribed' | 'failed';
  durationSec: number | null;
  mimeType: string;
  error: string | null;
}

export interface RecordingDetail extends RecordingSummary {
  audio: RecordingAudio[];
}

export interface PlaylistImportResult {
  playlistTitle: string | null;
  dryRun: boolean;
  created: {
    recordingId: string | null;
    videoId: string;
    title: string;
    durationSec: number | null;
    status: 'approved' | 'proposed';
    note: string | null;
    jobId: string | null;
  }[];
  skipped: {
    videoId: string;
    title: string;
    reason: 'already_imported' | 'unavailable';
    recordingId: string | null;
  }[];
}

export interface RecordingOpOutputs {
  'recordings.list': RecordingSummary[];
  'recordings.get': RecordingDetail;
  'recordings.importYoutube': { recording: RecordingSummary; jobId: string | null };
  'recordings.importPlaylist': PlaylistImportResult;
  'recordings.createUpload': { recording: RecordingSummary; audioId: string; upload: UploadTarget };
  'recordings.completeUpload': { recording: RecordingSummary; jobId: string | null };
  'recordings.playbackUrl': { url: string; mimeType: string; expiresAt: string } | null;
  'recordings.retranscribe': { recordingId: string; jobId: string };
  'recordings.approve': { recording: RecordingSummary; jobId: string | null };
  'recordings.reject': { recording: RecordingSummary };
  'recordings.delete': { deleted: boolean };
  'recordings.transcript': TranscriptOpOutputs['transcript.text'];
  'recordings.transcriptTurns': TranscriptOpOutputs['transcript.get'];
  'recordings.findInTranscript': TranscriptOpOutputs['transcript.find'];
  'recordings.editTranscript': TranscriptOpOutputs['transcript.edit'];
  'recordings.reviewTranscript': TranscriptOpOutputs['transcript.review'];
  'recordings.forgetVoice': TranscriptOpOutputs['transcript.forgetVoice'];
}

export interface RecordingCompactOpOutputs {
  'recordings.editTranscript': TranscriptCompactOpOutputs['transcript.edit'];
}
