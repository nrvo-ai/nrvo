# The team's YouTube sign-in, and the local import helper

Read this when `media_youtubeAccess` says the sign-in is missing or failing, when an import fails
with "YouTube is blocking this server's downloads (bot check)", "…the cookies have probably
expired" or "YouTube requires a signed-in account", or when the user asks to set or refresh it.
Don't retry an import until the sign-in is fixed.

The AutoLogger server downloads videos itself, and YouTube blocks server downloads unless they are
signed in. Each team has one YouTube sign-in (the cookies of a browser signed in to YouTube) that
every show of the team uses. yt-dlp has no password login: cookies are the only way.

## Set the sign-in (owner or admin of the team; `teams_list` shows the role)

1. **Ask the user to sign in.** Ask them to open YouTube in a browser on this computer and sign in,
   preferably with a spare Google account in a browser profile used only for this: the cookies
   give full access to that account, and YouTube invalidates the server's copy when the same
   profile keeps using YouTube. Ask which browser and profile (`firefox`, `chrome`,
   `chrome:Profile 2`, …). Wait until they say they are signed in.
2. **Ask for consent before reading or sending any cookies.** Say what will happen: "I'll read the
   YouTube cookies of <browser> on this computer and upload the youtube.com / google.com ones to
   <AutoLogger URL> as the YouTube sign-in of team <team name>. Anyone who can read the server's
   database can use them to act as that Google account. OK?" Go on only after a clear yes. If they
   decline, offer the local import helper (below).
3. **Export and upload.**
   - **Claude Code on the user's computer** (needs `yt-dlp`): export to a private temp file and
     keep only the YouTube lines:

     ```sh
     d=$(mktemp -d) && yt-dlp --cookies-from-browser <browser> --cookies "$d/c.txt" \
       --skip-download --quiet --no-warnings 'https://www.youtube.com/watch?v=jNQXAC9IVRw'
     grep -E '^(#HttpOnly_)?\.youtube\.com' "$d/c.txt"; rm -rf "$d"
     ```

     yt-dlp may print a format error; the file is still written. Chrome may need to be closed;
     macOS may show a keychain prompt. Pass the text as `cookies` to
     `media_setYoutubeCookies({ showId, cookies })` (or `teamId`). Never repeat cookie values in
     your messages. If `AUTOLOGGER_URL` and `AUTOLOGGER_TOKEN` are set, the helper does the same
     without the cookies passing through the conversation:
     `node autologger-import.mjs youtube-login --team <teamId> --cookies-from-browser <browser>`.
   - **Anywhere else** (cloud, remote agent): you can't read their browser. Ask them to run the
     `youtube-login` command themselves, or to paste a cookies.txt export into
     **Settings › Team details › YouTube access**.
4. **Check the result.** `check.ok: true` → done. `check.ok: false` means YouTube already refused
   them (signed out, or the browser rotated them since the export): ask the user to reload YouTube
   signed in and export again.

Tell the user the sign-in works for every show of the team, and that signing out of YouTube in
that profile, or using YouTube a lot in it, ends it; it can be refreshed the same way.
`media_setYoutubeCookies` with `cookies: null` removes it.

## Fallback: the local import helper

For users who don't want to give the server a sign-in, or videos the signed-in account can't
watch. The helper downloads on the user's computer with their browser's YouTube login and uploads
only the audio; cookies never leave their machine.

1. `curl -fLO <AUTOLOGGER_URL>/api/importer/autologger-import.mjs` (Node 22+, `yt-dlp` on `PATH`).
   It needs `AUTOLOGGER_URL` (the server origin) and `AUTOLOGGER_TOKEN`, a personal access token
   from **Settings › Agents › Personal access tokens**. Ask the user to set the token in their
   environment; never ask them to paste it into the chat.
2. Preview, then import:
   `node autologger-import.mjs playlist '<url>' --show <showId> --cookies-from-browser <browser> --dry-run`,
   then the same without `--dry-run`. One video: `video '<url>' --session <sessionId>` (or
   `--show <showId>`). Options: `--order reverse`, `--title-template "{episode}: {title}"`,
   `--no-transcribe`. `node autologger-import.mjs --help` prints the rest.
3. Re-running resumes (stored audio is skipped). Sessions look like server imports
   (`sourceKind: "youtube"`, `sourceUrl`); `media_list` shows `sourcePrivate: true` for audio from
   private videos.
