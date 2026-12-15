---
name: import-files
description: Import local audio or video files (mp3, m4a, wav, flac, ogg, webm, mp4, mov…) into an AutoLogger show — one session per file, uploaded and transcribed — or add a recording to an existing session. Uses the server's upload ops for a few files, and the autologger-import helper for a folder, a CSV manifest or large archives. Use for "import these recordings", "upload my episode archive", "add this audio file to the session". Not for YouTube links or playlists (use `autologger:import-videos`).
argument-hint: "<file, folder or manifest.csv> [show]"
---

# Import local audio files

Every write here is attributed to the user. Agents cannot delete sessions, so preview with
`dryRun: true` (or the helper's `--dry-run`) before creating anything. Media writes are not in the
change log.

## 1. Where the files are, and which route

Find the show (`shows_list`; ask if it is ambiguous). Then pick a route:

| Situation                                                                                  | Route                  |
| ------------------------------------------------------------------------------------------ | ---------------------- |
| More than ~5 files, any file over 32 MiB, a folder, or a CSV of titles/episodes/dates      | **A. Import helper**   |
| 1–5 files under 32 MiB on this machine, and you have a shell                               | **B. Upload ops**      |
| One recording to add to a session that already exists                                      | **C. One upload**      |
| The files are on the user's computer and you have no shell there (claude.ai, another host) | **A**, run by the user |

Never read the audio into the conversation; only shell commands touch the bytes.

## 2. Metadata before upload

Transcription starts as soon as an upload completes, so settle titles, episode numbers, dates and
**key terms** (guest names, jargon; they steer transcription) first. Derive them from file names
and what the user tells you; show the plan as a short table and get a yes before uploading.
Defaults: title = file name without extension, episode = the show's next number, date = today.
Ask whether to transcribe now (`transcribe: false` only stores the audio; `media_retranscribe`
later).

## A. Import helper (`autologger-import files`)

The helper is one Node ≥ 22 file served by the server: `curl -fLO <AutoLogger URL>/api/importer/autologger-import.mjs`.
It needs `AUTOLOGGER_URL` and `AUTOLOGGER_TOKEN` (a personal access token: Settings › Agents ›
Personal access tokens). Never print, echo or write the token to a file; if it is not in the
environment, ask the user to export it in their shell.

```sh
node autologger-import.mjs files <folder | manifest.csv> --show <showId> --dry-run
node autologger-import.mjs files <folder | manifest.csv> --show <showId> [--no-transcribe] [--parallel 3]
```

- A folder imports its audio/video files (not subfolders) in name order, titled by file name.
- For titles, episodes, dates or key terms, write a CSV manifest next to the files. First row
  names the columns: `file` (path relative to the CSV), optional `title`, `episode`,
  `episodeDate` (YYYY-MM-DD), `notes`, `keyTerms` (separated by `;`).
- Re-running the same command resumes: uploaded files are skipped, unfinished ones continue in
  the same sessions.

Run it yourself when the files and a shell are on this machine; otherwise give the user the exact
commands (and the manifest content) to run.

## B. Upload ops (a few small files)

1. Collect each file's exact size (`stat -c %s`, macOS `stat -f %z`) and MIME type (`audio/mpeg`
   mp3, `audio/mp4` m4a, `audio/aac`, `audio/wav`, `audio/flac`, `audio/ogg` ogg/opus, `audio/webm`,
   `audio/aiff` aif/aiff, `video/mp4`, `video/quicktime` mov).
2. `media_importFiles {showId, files: [{fileName, sizeBytes, mimeType, title?, episode?, episodeDate?, notes?, keyTerms?}], dryRun: true}`;
   check titles and episode numbers, then call again without `dryRun`. Re-calling with the same
   list never duplicates: files come back `created`, `resumed` or `skipped`.
3. For each file with an `upload`:
   - `uploadUrl`: `curl -sSf -X PUT -T <file> -H '<each header from headers>' '<uploadUrl>'`
     (the URL expires in 15 minutes: PUT right away).
   - `parts` (should not happen under 32 MiB; if it does, prefer route A): for each part not
     `uploaded`, cut bytes `[offset, offset + sizeBytes)` to a temp file with
     `dd if=<file> of=<tmp> bs=1M iflag=skip_bytes,count_bytes skip=<offset> count=<sizeBytes> status=none`
     and `curl -sSf -X PUT -T <tmp> '<url>'`.
4. `media_completeUploads {segmentIds, transcribe}`. Anything in `pending` lists what is missing:
   PUT it and call again with those ids.

## C. One recording into an existing session

`media_createUpload {sessionId, origin: "file", fileName, mimeType, sizeBytes}` → PUT as in B.3 →
`media_completeUpload {segmentId, transcribe}`. It becomes the session's next audio segment.

## 3. Wait and check

- Wait with `jobs_list {kinds: ["transcribe"], waitSec}` (long-polls; ignore waveform jobs).
- Then `sessions_list {showId}`: one session per file, with the expected titles and episodes. For
  each failed job, report its error; re-run the same helper command or `media_importFiles` call
  to resume.
- Report: sessions created, skipped and resumed, which are transcribed, and anything that failed.

## 4. Optional: annotate

If the user wants the new sessions annotated: one or two sessions, run the per-session skills
(`autologger:transcript-cleanup`, `autologger:session-topics`, `autologger:log-moments`,
`autologger:show-wiki`); more, or a whole show, hand to `autologger:knowledge-graph` with the
show id and the new session ids.
