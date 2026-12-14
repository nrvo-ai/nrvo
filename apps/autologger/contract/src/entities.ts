// API entity shapes. These are what ops return and what the web renders.
// Times are ISO strings; session-relative times are seconds (`*Sec`) or frames (`*Frames`).

import type { TranscriptRule, TranscriptStatus } from '@nrvo/transcripts/contract';
import type { DashboardSpec } from './dashboard.ts';

export type TeamRole = 'owner' | 'admin' | 'member';
export type UserStatus = 'pending' | 'active' | 'disabled';

import type { Via } from '@nrvo/kernel-pg/contract';
import type { Moment, MomentEntity } from '@nrvo/knowledge/contract';

export type { Via };
export type ShowAccess = 'manage' | 'write' | 'read';

export type { UserRef } from '@nrvo/kernel-pg/contract';

import type { UserRef } from '@nrvo/kernel-pg/contract';
import type { CompilationStatus } from '@nrvo/media/contract';

export interface Me {
  id: string;
  email: string;
  name: string;
  pictureUrl: string | null;
  status: UserStatus;
  isSuperadmin: boolean;
  teams: Team[];
}

export interface Team {
  id: string;
  name: string;
  role: TeamRole;
  createdAt: string;
}

export interface TeamMember {
  userId: string;
  email: string;
  name: string;
  pictureUrl: string | null;
  role: TeamRole;
  joinedAt: string;
  /** Show ids the member is granted (owner/admin implicitly see all). */
  grants: { showId: string; canWrite: boolean }[];
}

export interface TeamInvite {
  email: string;
  role: TeamRole;
  invitedAt: string;
  invitedBy: UserRef | null;
}

export interface TeamDetail extends Team {
  members: TeamMember[];
  invites: TeamInvite[];
}

export type CategoryKind = 'button' | 'dropdown' | 'text' | 'toggle';

export interface Category {
  id: string;
  showId: string;
  /** 0-based; positions 0–8 map to hotkeys 1–9. */
  position: number;
  name: string;
  color: string;
  kind: CategoryKind;
  options: string[];
  onLabel: string;
  offLabel: string;
}

export type TranscriptionEngine = 'deepgram' | 'stt';
export type TranscriptionQuality = 'fast' | 'accurate';
export type TranscriptionStyle = 'verbatim' | 'clean';

export interface Show {
  id: string;
  teamId: string;
  teamName: string;
  name: string;
  code: string;
  nextEpisode: number;
  defaultFrameRate: number;
  titleSuffix: 'date' | 'episode' | 'none';
  /** Transcription: Deepgram smart formatting (numerals, dates, currency…). Default true. */
  smartFormat: boolean;
  /** Transcription: key terms the transcriber should favour (Deepgram keyterm prompting). */
  keyTerms: string[];
  /** Transcription: find/replace rules applied, in order, to every new transcription. */
  transcriptRules: TranscriptRule[];
  /** Transcription: who transcribes, `deepgram` (default) or `stt` (the stt service). */
  transcriptionEngine: TranscriptionEngine;
  /** stt only: `fast` (default) or `accurate`. */
  transcriptionQuality: TranscriptionQuality;
  /** stt accurate only: `verbatim` or `clean`; null = the model's default (verbatim). */
  transcriptionStyle: TranscriptionStyle | null;
  /** stt only: re-run fast transcripts in accurate mode in the nightly window. */
  accurateRerun: boolean;
  createdAt: string;
  access: ShowAccess;
  sessionCount: number;
  lastSessionAt: string | null;
}

/**
 * A team's YouTube sign-in for the server's yt-dlp (media.youtubeAccess), used by all its shows.
 * Never includes the cookies themselves.
 */
export interface YoutubeAccess {
  teamId: string;
  teamName: string;
  /** Cookies are stored for this team. */
  configured: boolean;
  /** The server also has instance-wide cookies (YTDLP_COOKIES_FILE), used when the team has none. */
  serverCookies: boolean;
  updatedAt: string | null;
  updatedBy: { id: string; name: string } | null;
  /** Earliest expiry of the stored sign-in cookies, when they have one. */
  expiresAt: string | null;
  /** Last time YouTube accepted / refused the cookies (refused = bot check or sign-in error). */
  lastOkAt: string | null;
  lastFailedAt: string | null;
  lastError: string | null;
}

export type MediaSource = 'recorded' | 'file' | 'youtube';

export interface Session {
  id: string;
  showId: string;
  showName: string;
  title: string;
  episode: string;
  episodeDate: string | null;
  notes: string;
  frameRate: number;
  startOffsetFrames: number;
  isRolling: boolean;
  rollStartedAt: string | null;
  elapsedFrames: number;
  take: number;
  eventCount: number;
  audioSeconds: number;
  transcriptStatus: TranscriptStatus;
  sourceKind: MediaSource | null;
  sourceUrl: string | null;
  /** Transcription: key terms for this session only, sent before the show's key terms. */
  keyTerms: string[];
  /** Transcription overrides for this session; null = the show's setting. */
  transcriptionEngine: TranscriptionEngine | null;
  transcriptionQuality: TranscriptionQuality | null;
  transcriptionStyle: TranscriptionStyle | null;
  archivedAt: string | null;
  createdAt: string;
  /** When the session row (title, clock, transport, source…) last changed; not bumped by its
   *  events, recordings or transcript. Clients use it to drop a result older than a live push. */
  updatedAt: string;
  createdBy: UserRef | null;
  access: ShowAccess;
}

/** sessions.get: a session plus its unfinished transcription work. */
/**
 * An event button as sessions.get lists it for agents: `options` only on dropdowns, the labels
 * only on toggles (the values an event's `value` takes).
 */
export interface SessionButton {
  id: string;
  name: string;
  kind: CategoryKind;
  options?: string[];
  onLabel?: string;
  offLabel?: string;
}

export interface SessionDetail extends Session {
  transcriptJob: TranscriptJob | null;
  /** MCP callers only: the show's event buttons in hotkey order (the web uses categories.list). */
  categories?: SessionButton[];
}

export type EventSource = 'operator' | 'companion' | 'agent' | 'import';

export interface SessionEvent {
  id: string;
  sessionId: string;
  categoryId: string | null;
  category: string;
  color: string;
  message: string;
  /** Dropdown option / toggle state ("ON"/"OFF") when the category has one. */
  value: string | null;
  timecodeFrames: number | null;
  /** Seconds from the session start (lines up with transcript times); null without a timecode. */
  atSec: number | null;
  wallTime: string;
  take: number;
  source: EventSource;
  createdBy: UserRef | null;
  createdAt: string;
  updatedAt: string;
}

export type SegmentStatus = 'uploading' | 'ready' | 'transcribing' | 'transcribed' | 'failed';

export interface AudioSegment {
  id: string;
  sessionId: string;
  ordinal: number;
  /** Session time where this segment starts. */
  startSec: number;
  durationSec: number | null;
  mimeType: string;
  origin: MediaSource;
  fileName: string | null;
  /** YouTube origin: the video URL the audio came from (null for older imports). */
  sourceUrl: string | null;
  /**
   * Uploaded by the local import helper from a video the server cannot download (private):
   * compilations of it must be built locally (compilations.create buildLocally).
   */
  sourcePrivate: boolean;
  status: SegmentStatus;
  error: string | null;
  /** Waveform peaks have been computed (read them with media.waveform). */
  hasWaveform: boolean;
  createdAt: string;
}

/** One audio segment's waveform peaks (media.waveform). */
export interface SegmentWaveform {
  segmentId: string;
  /** Session second where the segment (peak 0) starts. */
  startSec: number;
  durationSec: number | null;
  /**
   * Presigned GET (JSON {version: 1, peaksPerSec, durationSec, peaks}; peaks is base64 of one
   * byte per 1/peaksPerSec s: max |sample| scaled to 0–255).
   */
  url: string;
  expiresAt: string;
}

export interface Topic {
  id: string;
  sessionId: string;
  startSec: number;
  durationSec: number;
  level: number;
  title: string;
  summary: string;
  createdBy: UserRef | null;
  via: Via;
  createdAt: string;
}

export interface Dashboard {
  id: string;
  sessionId: string;
  title: string;
  spec: DashboardSpec;
  revision: number;
  createdBy: UserRef | null;
  updatedBy: UserRef | null;
  via: Via;
  createdAt: string;
  updatedAt: string;
}

export type ChangeEntity =
  | 'event'
  | 'topic'
  /** A pre-v2 transcript segment edit: history only, no longer undoable. */
  | 'transcript_segment'
  /** A transcript correction (transcript.edit, transcript.replace). */
  | 'transcript_edit'
  /** Who a speaker cluster of a session is (transcript.edit with speakerLabel). */
  | 'session_speaker'
  /** An enrolled voice of a team speaker (transcript.edit enrollVoice, transcript.forgetVoice). */
  | 'speaker_voiceprint'
  /** The active transcription run of a recording (transcript.import, transcript.setActiveRun). */
  | 'stt_run'
  /**
   * A show's transcription settings (keyTerms, transcriptRules, smartFormat, engine, quality,
   * style, accurateRerun), changed by shows.update or transcript.promote.
   */
  | 'show_transcription'
  /** A show's other settings (name, code, defaultFrameRate, titleSuffix, nextEpisode), by shows.update. */
  | 'show_settings'
  | 'dashboard'
  | 'wiki_page'
  | 'category'
  /** A session clock change (frameRate, startOffsetFrames) from sessions.update. */
  | 'session'
  /** A recording's transcription status (status, error), e.g. set by transcript.import. */
  | 'audio_segment';

export interface Change {
  id: string;
  at: string;
  actor: UserRef | null;
  via: Via;
  /** The MCP client (via mcp) or the Companion device name (via companion) that made the change. */
  clientName: string | null;
  op: string;
  entity: ChangeEntity;
  entityId: string;
  kind: 'create' | 'update' | 'delete';
  summary: string;
  sessionId: string | null;
  /** Null for team-level changes (team wiki pages), which carry teamId. */
  showId: string | null;
  teamId: string | null;
  revertedAt: string | null;
  revertOf: string | null;
  /** Shared by every change one op call wrote; null on changes logged before groups existed. */
  groupId: string | null;
  /** changes.list with grouped: true — how many changes this row stands for (only when > 1). */
  groupSize?: number;
  /** With groupSize: how many of them are already undone. */
  groupUndone?: number;
  /**
   * With groupSize: how many changes the whole group has, in every session (the session filter
   * only counts its own). changes.revertGroup undoes all of them.
   */
  groupTotal?: number;
  /**
   * Session content (event, topic, transcript segment): where in the session the change was, in
   * seconds from the session start — from its `after` snapshot, or `before` for a delete. Absent
   * for other changes and for untimed events.
   */
  atSec?: number;
  /**
   * Transcript segment edits (#430): the segment's text and/or speaker before and after the
   * change, only for what changed (text cut to 500 characters).
   */
  text?: { before: string; after: string };
  speaker?: { before: string; after: string };
}

export interface ApiToken {
  id: string;
  kind: 'pat' | 'oauth';
  name: string;
  clientName: string | null;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

export interface CompanionDevice {
  id: string;
  name: string;
  showId: string;
  targetSessionId: string | null;
  createdAt: string;
  lastSeenAt: string | null;
  online: boolean;
}

export interface Job {
  id: string;
  kind: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  sessionId: string | null;
  /** Set when listing a whole show (jobs.list with showId). */
  sessionTitle?: string;
  /** Jobs about one audio segment (transcribe, waveform): that segment's id (media.list). */
  segmentId?: string;
  /** youtube_import jobs: the video URL being imported (pass it to media.importYoutube to retry). */
  sourceUrl?: string;
  /** compile jobs (show-level, sessionId null): the compilation they build. */
  compilationId?: string;
  /** compile jobs listed by showId: the compilation's title; absent once it was deleted. */
  compilationTitle?: string;
  /** Queued jobs only (jobs.list): jobs ahead of this one in the worker queue, 0 = next. */
  queuePosition?: number;
  /**
   * Queued and running jobs (jobs.list): rough estimate of seconds until the job finishes, from
   * recent finished jobs of the same kind. Absent when there is no history to estimate from.
   */
  etaSec?: number;
  error: string | null;
  progress: string | null;
  /** When the current (or last) attempt started; null while queued. */
  startedAt: string | null;
  /** Failed jobs: when the failure was acknowledged with jobs.dismiss; null otherwise. */
  dismissedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type { CompilationStatus } from '@nrvo/media/contract';

export interface CompilationClip {
  sessionId: string;
  /** The session's current title (its title at creation if the session was deleted since). */
  sessionTitle: string;
  /** Seconds from the session start, as transcript_text's @seconds. */
  startSec: number;
  endSec: number;
  label?: string;
  /** The "Compilation" event logged for this clip in its session (absent with logEvents: false). */
  eventId?: string;
}

/** A video built by the worker from ranges of YouTube-sourced sessions (compilations.*). */
export interface Compilation {
  id: string;
  showId: string;
  title: string;
  status: CompilationStatus;
  /** While queued or running, e.g. "clip 3/12". */
  progress?: string;
  /** When failed: why. */
  error?: string;
  /**
   * Built by the local import helper (`autologger-import compile <id>`) instead of the server:
   * it stays queued until the helper uploads the MP4 (compilations.completeUpload).
   */
  buildLocally: boolean;
  clips: CompilationClip[];
  /** Seconds: the sum of the clip lengths, then the built video's measured length once ready. */
  durationSec: number;
  sizeBytes?: number;
  /** Queued only: jobs the worker starts before this compilation's build, 0 = next (as jobs.list). */
  queuePosition?: number;
  /**
   * Queued and running: rough seconds until the video is ready, from recent builds' time per clip
   * second (as jobs.list etaSec). Absent when there is no history to estimate from.
   */
  etaSec?: number;
  /** Ready only: presigned GET of the MP4, valid about 1 hour (see urlExpiresAt). */
  url?: string;
  urlExpiresAt?: string;
  createdBy: UserRef | null;
  createdAt: string;
  updatedAt: string;
}

/** sessions.get: the queued or running job that will produce the session's transcript. */
export interface TranscriptJob {
  id: string;
  kind: string;
  status: 'queued' | 'running';
  queuePosition?: number;
  etaSec?: number;
}

export interface AdminUser {
  id: string;
  email: string;
  name: string;
  status: UserStatus;
  isSuperadmin: boolean;
  createdAt: string;
  teams: { id: string; name: string; role: TeamRole }[];
}

export interface SearchHit {
  /** 'comment' (a YouTube comment) only when asked for in kinds. */
  kind: 'event' | 'transcript' | 'topic' | 'wiki' | 'session' | 'comment';
  id: string;
  sessionId: string | null;
  /** Null for a team wiki page (showName is then the team's name). */
  showId: string | null;
  /** Set for a team wiki page. */
  teamId?: string;
  sessionTitle: string | null;
  /**
   * The session's episode date (`YYYY-MM-DD`), or its creation time (ISO instant) when it has no
   * episode date — tells apart sessions with the same title. Null for wiki hits.
   */
  sessionDate: string | null;
  showName: string;
  title: string;
  snippet: string;
  /** Session seconds for event/transcript/topic hits, and a comment's first timestamp. */
  atSec: number | null;
  /** Where a transcript line or topic ends (session seconds); null for events, wiki pages, sessions and zero-length topics. */
  endSec: number | null;
  /** Fused relevance (reciprocal rank fusion across kinds): higher is better, within one result. */
  rank: number;
}

/** A video timestamp written in a YouTube comment, in session seconds. */
export interface CommentAnchor {
  startSec: number;
  /** Set when the comment wrote a range ("12:34-13:10"), and on `meaning` anchors. */
  endSec: number | null;
  /**
   * Only on anchors found by meaning: the comment wrote no time, and its text was matched to the
   * transcript window it describes (media.embed); score = cosine similarity (0.5 and up).
   */
  source?: 'meaning';
  score?: number;
}

/** One stored YouTube comment of a session's video (comments.list). */
export interface YoutubeComment {
  /** YouTube's comment id. */
  id: string;
  sessionId: string;
  /** Set when listing a whole show. */
  sessionTitle?: string;
  episode?: string;
  episodeDate?: string | null;
  /** YouTube's id of the comment this replies to; null for top-level comments. */
  parentId: string | null;
  text: string;
  /** Set when text was cut (comments.list fullText: false). */
  truncated?: true;
  likes: number;
  pinned: boolean;
  /** Hearted by the channel. */
  hearted: boolean;
  byUploader: boolean;
  /** The uploader's display name (only stored for the uploader's own comments). */
  uploaderName: string | null;
  /** Approximate: YouTube only says "3 weeks ago". */
  postedAt: string | null;
  /**
   * How the comment reacts, classified by media.embed (top-level comments it embeds and every
   * comment with a timestamp): enjoyed, complaint or other. Absent until classified.
   */
  reaction?: 'enjoyed' | 'complaint' | 'other';
  anchors: CommentAnchor[];
}

/** Moments many comments point at (comments.list groupBy "hotspot"). */
export interface CommentHotspot {
  sessionId: string;
  sessionTitle?: string;
  episode?: string;
  episodeDate?: string | null;
  startSec: number;
  endSec: number;
  comments: number;
  likes: number;
  score: number;
  /** Of `comments`, how many wrote no time and were placed by meaning (absent when none). */
  byMeaning?: number;
  /** The most-liked comments of the hotspot, up to 3 (text cut at 300 characters). */
  top: { id: string; text: string; likes: number; atSec: number; byMeaning?: true }[];
  /**
   * With `covered: true`: how many wiki citations (show wiki and team wiki) overlap the hotspot,
   * and the 3 starting closest to it. citations 0 = the wiki has nothing there yet.
   */
  citations?: number;
  coveredBy?: { pageId: string; title: string; startSec: number; endSec: number | null }[];
}

/** Matching comments per session (comments.list groupBy "session"). */
export interface CommentSessionCount {
  sessionId: string;
  sessionTitle: string;
  episode: string;
  episodeDate: string | null;
  comments: number;
  likes: number;
}

export type CommentList = (
  | { total: number; comments: YoutubeComment[] }
  | { total: number; hotspots: CommentHotspot[] }
  | { total: number; sessions: CommentSessionCount[] }
) & {
  /** Why nothing matched when the query itself can match nothing (only stop words). */
  note?: string;
};

export interface Capabilities {
  googleAuth: boolean;
  devLogin: boolean;
  storage: boolean;
  transcription: boolean;
  /** The stt transcription service is configured (STT_URL): shows may choose the `stt` engine. */
  stt: boolean;
  youtube: boolean;
  publicUrl: string;
  /** Signed-out visitors at `/` see the public landing page; false sends them to /login (LANDING_PAGE=0). */
  landingPage: boolean;
  /**
   * Base URL of an external copy of the docs (DOCS_URL); the web app's doc links resolve as
   * `<docsUrl>/<section>/<slug>` (e.g. `<docsUrl>/developers/mcp-server`). Null keeps the
   * built-in pages at `/docs/<section>/<slug>`.
   */
  docsUrl: string | null;
}

// ── knowledge graph ─────────────────────────────────────────

/** One clip candidate of an episode (moments.highlights). */
export interface MomentHighlight {
  /** The clip, snapped to whole transcript lines (seconds from the session start). */
  startSec: number;
  endSec: number;
  /** Audience score (the hotspot's: likes plus a weight per comment); 0 for wiki-only picks. */
  score: number;
  /** Why it is here: viewers pointed at it (`comments`), the wiki calls it a best moment (`wiki`). */
  signals: ('comments' | 'wiki')[];
  /** Distinct comments pointing into it, how many of them by meaning (no time written), their likes. */
  comments: number;
  byMeaning: number;
  likes: number;
  /** The chapter (topic) it starts in. */
  chapter?: string;
  /** What happens: the wiki sentence citing it most closely, and its page. */
  description?: string;
  page?: string;
  /** The transcript lines of the clip ("Speaker: text"), cut at ~500 characters. */
  transcript: string;
  /** Most-liked comments pointing into it (up to 3). */
  topComments: { text: string; likes: number; byMeaning?: true }[];
}

export interface MomentHighlights {
  sessions: {
    sessionId: string;
    sessionTitle: string;
    episode: string | null;
    highlights: MomentHighlight[];
  }[];
}

/** Moments of one session merged into one range (`moments.search` with `mergeGapSec`). */
export interface MomentClip {
  sessionId: string;
  sessionTitle: string;
  startSec: number;
  endSec: number;
  /** The first moment's title plus how many more were merged. */
  label: string;
  momentIds: string[];
  entities: MomentEntity[];
}

export interface MomentSearch {
  /** Matching moments before limit/offset. */
  total: number;
  moments: Moment[];
  /** Offset of the next page, or null when this was the last. */
  nextOffset: number | null;
  /** Only with `mergeGapSec`: this page's moments merged per session into clip ranges. */
  clips?: MomentClip[];
  /** `entities` / `pages` values that matched no page title, alias or id; an unknown entity leaves no results. */
  unknownEntities?: string[];
  /**
   * True when the results include moments matching only part of `query` (at least half its
   * words, ranked after every full match): fewer than a page matched every word.
   */
  relaxedQuery?: boolean;
  /** True when the query was also matched by meaning (transcript windows, media.embed). */
  byMeaning?: boolean;
  /** True when more transcript lines matched than one search considers (5000, best first): narrow by session or query. */
  transcriptCapped?: boolean;
  /** Why nothing matched when the query itself can match nothing (only stop words). */
  note?: string;
}

/** A moment in `moments.search` with `compact: true`: text trimmed, entities as titles. */
export interface CompactMoment {
  kind: Moment['kind'];
  id: string;
  sessionId: string;
  sessionTitle: string;
  startSec: number;
  endSec: number | null;
  title: string;
  /** At most ~160 characters. */
  text: string;
  /** Citations only: the citing page's title. */
  page?: string;
  entities: string[];
  matchedBy?: Moment['matchedBy'];
}

/** A clip in `moments.search` with `compact: true`. */
export interface CompactMomentClip {
  sessionId: string;
  sessionTitle: string;
  startSec: number;
  endSec: number;
  label: string;
  /** How many moments were merged into it. */
  moments: number;
}

export interface CompactMomentSearch {
  total: number;
  moments: CompactMoment[];
  nextOffset: number | null;
  clips?: CompactMomentClip[];
  unknownEntities?: string[];
  relaxedQuery?: boolean;
  transcriptCapped?: boolean;
  note?: string;
}
