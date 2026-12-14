// The transcribe pipeline every variant runs for one recording: transcribe it with apps/stt
// (runSttJob: submit or resume the service's job, poll it, read and validate the run it PUT) and
// make the result the recording's transcript (storeTranscribedRun: insert the run, activate it,
// re-anchor earlier edits, apply the space's transcript rules as edits). The variant's worker
// supplies what is its own: the job payload it persists state in, the recording row (lock,
// status), the profile and the session terms. See transcripts-v2.md, "Phase 2 as built".

import { gunzipSync } from 'node:zlib';
import { type Db, newId, PermanentError, type Tx } from '@nrvo/kernel-pg';
import {
  deleteObject,
  getObjectBytes,
  presignServerGet,
  presignServerPut,
} from '@nrvo/kernel-pg/storage';
import { SttJobRequest, type SttJobStatus } from './contract/sttApi.ts';
import type { TranscriptRule } from './contract/transcriptRules.ts';
import { TranscriptRun } from './contract/transcriptRun.ts';
import { EditWriter, recordWorkerEdits } from './edits.ts';
import { lockTranscript } from './lock.ts';
import { ensureMigrated } from './migrateV2.ts';
import { recordingTurns } from './read.ts';
import { resolvedWords, resolveTranscript } from './resolve.ts';
import { JOB_RULES_BUDGET_MS, ruleCounts, runRules } from './rules.ts';
import { activateRun, insertRun } from './runs.ts';
import { type SttClient, SttServiceError, sttRetryable } from './stt.ts';
import { newSttCallbackSecret } from './sttCallback.ts';

/** What a transcribe job persists about its stt service job (in the variant's job payload). */
export interface SttJobState {
  jobId?: string;
  runId: string;
  profileVersion?: number;
  resubmits?: number;
  /** ms, first submit of this run: the STT_JOB_TIMEOUT_MIN deadline runs from it. */
  submittedAt?: number;
  /** The HMAC key of the service's callbacks for this run (with `callbackUrl`). Never returned
   * by an op: job payloads stay on the server. */
  callbackSecret?: string;
  /** The service job submitted with a callback (polls back off longer only for that one). */
  callbackJobId?: string;
}

/** The recording was deleted while its stt job ran (the service job is cancelled). */
export class RecordingGone extends Error {}

/** The service's outputs a final run asks for. */
const STT_OUTPUTS: string[] = ['words', 'alternatives', 'speakers', 'spans', 'cutPoints', 'energy'];

/**
 * The audio and result URLs must outlive the service's queue wait and an accurate run of a long
 * recording. The service downloads the audio when it starts the job (and again if it restarts
 * mid-job and re-queues it), at most `timeoutMin` after the first submit, when the variant
 * cancels it; every resubmit signs fresh URLs. So: the job timeout plus an hour, at least 12 h.
 */
export const sttUrlTtlSec = (timeoutMin: number) =>
  Math.max(12 * 3600, Math.ceil(timeoutMin * 60) + 3600);

/** A service error as the job queue should treat it: retried, or failed for good. */
export function sttFailure(e: unknown): Error {
  if (sttRetryable(e)) return e instanceof Error ? e : new Error(String(e));
  return new PermanentError((e as Error).message ?? String(e));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface SttJobOptions {
  client: SttClient;
  /** `callbacks`: the polled service job will call back, so polls only back that up. */
  pollDelayMs: (polls: number, opts: { callbacks: boolean }) => number;
  /** The variant's job id (part of the idempotency key). */
  jobId: string;
  /** The stt state the job persisted on an earlier attempt, if any. */
  state: SttJobState | undefined;
  /** Persist the stt state in the job (it must survive restarts and retries). */
  saveState(state: SttJobState): Promise<void>;
  audio: { objectKey: string; mimeType: string };
  /** Where the service PUTs the run (gzip JSON); the run's stored copy. */
  resultKeyFor(runId: string): string;
  /** The vocabulary profile: its id on the service and a sync that returns its version. */
  profileId: string;
  syncProfile(force: boolean): Promise<{ version: number; terms: number }>;
  sessionTerms: string[];
  quality: 'fast' | 'accurate';
  style: 'verbatim' | 'clean' | null;
  /** Cancel the service job this long after the run's first submit (STT_JOB_TIMEOUT_MIN). */
  timeoutMin: number;
  /** Whether the recording still exists (checked on every poll). */
  recordingExists(): Promise<boolean>;
  setProgress(text: string): Promise<void>;
  /**
   * Where the service POSTs its signed callback when the job ends (the variant's
   * STT_CALLBACK_ROUTE under STT_CALLBACK_URL); omitted: polling only.
   */
  callbackUrl?: string;
  /** Sleep between polls; a callback may end it early (SttWakeups.wait). Default: a timer. */
  wait?: (ms: number) => Promise<void>;
}

/**
 * Transcribe one recording with the stt service: sync the profile, submit (or resume) the
 * service's job, poll it with backoff, then read and validate the run it PUT. Errors follow the
 * contract: every job error code but `internal` is permanent; `profile_*` re-sends the profile and
 * resubmits (twice at most); `internal` and unknown codes are retried by the job queue with a
 * fresh service job; transport errors resume the same service job on the next attempt. The
 * deadline runs from the run's first submit (persisted). Throws RecordingGone when the recording
 * was deleted meanwhile. See transcripts-v2.md, "Resume vs retry".
 */
export async function runSttJob(
  o: SttJobOptions,
): Promise<{ run: TranscriptRun; runId: string; blobKey: string; note: string }> {
  let state = o.state;
  if (!state?.runId) {
    state = { runId: newId('run') };
    await o.saveState(state);
  }
  if (o.callbackUrl && !state.callbackSecret) {
    state = { ...state, callbackSecret: newSttCallbackSecret() };
    await o.saveState(state);
  }
  const runId = state.runId;
  const wait = o.wait ?? sleep;
  const resultKey = o.resultKeyFor(runId);
  const ttlSec = sttUrlTtlSec(o.timeoutMin);
  let profile = await o.syncProfile(false);
  const submit = async (): Promise<string> => {
    const resubmits = state!.resubmits ?? 0;
    const req = SttJobRequest.parse({
      mode: 'final',
      audio: {
        url: await presignServerGet(o.audio.objectKey, { ttlSec }),
        mimeType: o.audio.mimeType,
      },
      profile: { id: o.profileId, version: profile.version },
      sessionTerms: o.sessionTerms,
      outputs: STT_OUTPUTS,
      result: {
        putUrl: await presignServerPut(resultKey, {
          contentType: 'application/json',
          contentEncoding: 'gzip',
          ttlSec,
        }),
      },
      idempotencyKey: `${o.jobId}:${runId}:${resubmits}`,
      ...(o.callbackUrl && state!.callbackSecret
        ? { callback: { url: o.callbackUrl, secret: state!.callbackSecret } }
        : {}),
      quality: o.quality,
      ...(o.style ? { style: o.style } : {}),
    });
    const created = await o.client.submitJob(req).catch((e) => {
      throw sttFailure(e);
    });
    state = {
      ...state!,
      jobId: created.jobId,
      callbackJobId: req.callback ? created.jobId : undefined,
      profileVersion: profile.version,
      submittedAt: state!.submittedAt ?? Date.now(),
    };
    await o.saveState(state);
    return created.jobId;
  };
  /** Submit again (lost job, stale profile): a new idempotency key, the same deadline. */
  const resubmit = async (): Promise<string> => {
    state = { ...state!, resubmits: (state!.resubmits ?? 0) + 1 };
    return submit();
  };
  let sttJobId = state.jobId ?? (await submit());
  // From the run's first submit (persisted), so a resumed job does not get a fresh deadline.
  const deadline = (state.submittedAt ?? Date.now()) + o.timeoutMin * 60_000;
  let polls = 0;
  let transportErrors = 0;
  let lastProgress = '';
  for (;;) {
    // Deleted while the service works on it: stop the service job.
    if (!(await o.recordingExists())) {
      await o.client.cancelJob(sttJobId);
      throw new RecordingGone();
    }
    if (Date.now() > deadline) {
      await o.client.cancelJob(sttJobId);
      await o.saveState({ runId: newId('run') });
      throw new PermanentError(
        `stt did not finish within ${o.timeoutMin} min (STT_JOB_TIMEOUT_MIN); cancelled.`,
      );
    }
    let st: SttJobStatus;
    try {
      st = await o.client.getJob(sttJobId);
      transportErrors = 0;
    } catch (e) {
      if (e instanceof SttServiceError && e.code === 'not_found' && (state.resubmits ?? 0) < 2) {
        // The service lost the job (restarted with a fresh store): submit it again.
        sttJobId = await resubmit();
        continue;
      }
      if (sttRetryable(e) && ++transportErrors <= 10) {
        await wait(o.pollDelayMs(polls++, { callbacks: state.callbackJobId === sttJobId }));
        continue;
      }
      throw sttFailure(e);
    }
    if (st.status === 'done') break;
    if (st.status === 'failed' || st.status === 'cancelled') {
      const code = st.error?.code ?? (st.status === 'cancelled' ? 'cancelled' : 'internal');
      if (
        (code === 'profile_not_found' || code === 'profile_stale') &&
        (state.resubmits ?? 0) < 2
      ) {
        profile = await o.syncProfile(true);
        sttJobId = await resubmit();
        continue;
      }
      // A retry must not resume this finished service job: start from a fresh run next time.
      await o.saveState({ runId: newId('run') });
      if (st.status === 'cancelled')
        throw new PermanentError('The stt job was cancelled on the service.');
      throw sttFailure(new SttServiceError(code, `stt ${code}: ${st.error?.message ?? code}`));
    }
    const pct = Math.round(st.progress * 100);
    const progress = `stt ${o.quality}: ${st.stage ?? st.status} ${pct}%${st.etaSec ? `, about ${Math.ceil(st.etaSec / 60)} min left` : ''}`;
    if (progress !== lastProgress) {
      lastProgress = progress;
      await o.setProgress(progress);
    }
    await wait(o.pollDelayMs(polls++, { callbacks: state.callbackJobId === sttJobId }));
  }
  await o.setProgress('Reading the stt result');
  const bytes = await getObjectBytes(resultKey);
  if (!bytes) throw new Error(`stt finished but its result ${resultKey} is not in storage.`);
  const raw = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : Buffer.from(bytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new PermanentError('The stt result is not valid JSON.');
  }
  const checked = TranscriptRun.safeParse(parsed);
  if (!checked.success) {
    await deleteObject(resultKey).catch(() => {});
    await o.saveState({ runId: newId('run') });
    const issue = checked.error.issues[0];
    throw new PermanentError(
      `The stt result does not match TranscriptRun v1 (${issue?.path.join('.') || 'root'}: ${issue?.message ?? 'invalid'}).`,
    );
  }
  const run = checked.data;
  const note = `transcriber: stt ${run.model}${run.modelVersion ? `@${run.modelVersion}` : ''} (${o.quality}${o.style ? `, ${o.style}` : ''}), profile v${profile.version} with ${profile.terms} terms`;
  return { run, runId, blobKey: resultKey, note };
}

/** Whether a database error is a unique violation (the same run id stored twice). */
export const isUniqueViolation = (e: unknown) =>
  ((e as { cause?: { code?: string } })?.cause?.code ?? (e as { code?: string })?.code) === '23505';

export interface StoreRunOptions<R> {
  /** The source (AutoLogger: session) and recording (audio segment) the run belongs to. */
  sourceId: string;
  recordingId: string;
  runId: string;
  run: TranscriptRun;
  blobKey: string | null;
  actorId: string | null;
  quality: 'fast' | 'accurate' | null;
  /** The space's transcript replacement rules, applied as worker edits. */
  rules: TranscriptRule[];
  /** Row-lock the recording; false when it was deleted meanwhile (nothing is stored). */
  lockRecording(tx: Tx): Promise<boolean>;
  /** Mark the recording transcribed (and set its length when unknown); returns the row. */
  markTranscribed(tx: Tx, durationSec: number | undefined): Promise<R>;
}

/**
 * Make a transcriber's run the recording's transcript, in one transaction: migrate a pre-v2
 * transcript first, take the transcript lock, insert and activate the run (earlier edits are
 * re-anchored onto it, never lost), apply the space's rules as worker edits (in the change log,
 * one group per job), mark the recording transcribed. Null when the recording was deleted.
 * A unique violation on the run id means another attempt stored it (see isUniqueViolation).
 */
export async function storeTranscribedRun<R>(db: Db, o: StoreRunOptions<R>) {
  return db.transaction(async (tx) => {
    await ensureMigrated(tx, o.sourceId);
    await lockTranscript(tx, o.sourceId);
    if (!(await o.lockRecording(tx))) return null;
    const row = await insertRun(tx, {
      id: o.runId,
      sessionId: o.sourceId,
      audioSegmentId: o.recordingId,
      kind: 'final',
      run: o.run,
      blobKey: o.blobKey,
      createdBy: o.actorId,
      quality: o.quality,
    });
    const anchored = await activateRun(tx, row);
    const rules = o.rules;
    const turns = await recordingTurns(tx, o.recordingId);
    let counts = ruleCounts(rules, []);
    let skipped: TranscriptRule[] = [];
    if (rules.length && turns.length) {
      const ran = await runRules(
        tx,
        turns.map((t) => t.text),
        rules,
        { budgetMs: JOB_RULES_BUDGET_MS, onError: 'skip' },
      );
      counts = ruleCounts(rules, ran.counts);
      skipped = ran.skipped.map((x) => rules[x.index]!);
      const { lanes } = await resolvedWords(tx, o.sourceId);
      const writer = new EditWriter(
        tx,
        o.sourceId,
        lanes,
        { userId: o.actorId, via: 'worker' },
        () => '',
      );
      for (const [i, t] of turns.entries()) {
        const text = ran.texts[i]!.trim();
        if (!text || text === t.text || !t.words.length) continue;
        const [i0, i1] = writer.range(
          t.lane,
          (t.words[0]!.s + t.words[0]!.e) / 2,
          (t.words.at(-1)!.s + t.words.at(-1)!.e) / 2,
        );
        await writer.text(t.lane, i0, i1, text.split(/\s+/).filter(Boolean));
      }
      if (writer.rows.length) {
        await resolveTranscript(tx, o.sourceId);
        await recordWorkerEdits(tx, writer.rows, { sessionId: o.sourceId, actorId: o.actorId });
      }
    }
    const texts = (await recordingTurns(tx, o.recordingId)).map((t) => t.text);
    const duration = o.run.durationSec;
    const updated = await o.markTranscribed(
      tx,
      typeof duration === 'number' ? duration : undefined,
    );
    return { updated, anchored, counts, skipped, texts, words: row.stats.words };
  });
}
