// AutoLogger's client for the transcription service (apps/stt): the transcripts module's client
// (packages/transcripts/src/stt.ts) with this server's STT_URL and STT_TOKEN. AutoLogger polls job
// status; with STT_CALLBACK_URL set, the service's signed callbacks (src/http/sttCallbacks.ts)
// wake the polling worker job early (packages/transcripts/src/sttCallback.ts).

import { unavailable } from '@nrvo/kernel-pg';
import { createSttClient, createSttWakeups, STT_CALLBACK_ROUTE } from '@nrvo/transcripts';
import { env, sttConfigured } from '../env.ts';

export {
  SttServiceError as SttError,
  scrubSecrets,
  sttPollDelayMs,
  sttRetryable,
} from '@nrvo/transcripts';

/** Ops that pick the stt engine: fail with `unavailable` when this server has no stt service. */
export function requireStt(): void {
  if (!sttConfigured)
    throw unavailable(
      'The stt transcription service is not configured on this server (STT_URL and storage). Use transcriptionEngine "deepgram".',
    );
}

const client = createSttClient(() => env.stt);

/** The worker's early wake-ups of polling transcribe jobs (LISTEN STT_CALLBACK_CHANNEL). */
export const sttWakeups = createSttWakeups();

/** Where the service posts job `jobId`'s callback; undefined without STT_CALLBACK_URL. */
export function sttCallbackUrl(jobId: string): string | undefined {
  const base = env.stt.callbackUrl;
  return base ? base + STT_CALLBACK_ROUTE.replace(':jobId', encodeURIComponent(jobId)) : undefined;
}

/** PUT the team's profile; returns the version the service assigned. */
export const putSttProfile = client.putProfile;
/** Forget a team's profile on the service (team deleted). Missing profiles are fine. */
export const deleteSttProfile = client.deleteProfile;
export const submitSttJob = client.submitJob;
export const getSttJob = client.getJob;
export const cancelSttJob = client.cancelJob;
