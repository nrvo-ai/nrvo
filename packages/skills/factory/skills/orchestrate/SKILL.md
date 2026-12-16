---
name: orchestrate
description: Tells the person how to start, resume or re-register the agent factory's orchestrator, which runs as a program in a terminal (factory.mjs), not in a Claude Code session - the command for their folder, what it asks on first run, and how to keep it running in tmux. Use when the person asks to start, run or resume the factory, the orchestrator or the agent factory, or types /agent-factory:orchestrate. Not for explaining how the factory works, for checking on leads (use status) or stopping them (use stop).
---

# Start the factory's orchestrator

The orchestrator is a program, not this session: `factory.mjs` registers for a Factory team,
waits on Factory's inbox, claims new cards, starts one lead per card in tmux with the plugin's
launcher, restarts crashed leads and picks up waiting cards. It spends no model turns. Your job is
only to tell the person how to run it. Never run it yourself: it runs until stopped and asks
questions on its terminal.

1. Find the folder. Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/orchestrator-state.mjs" "$(pwd)"`.
   - `"role":"orchestrator"`: this folder holds the factory's registration. Starting here reuses
     it.
   - `"role":"lead"`: this is a lead's folder. Tell the person to start the factory in another
     folder (the one they started it in before, if any), and stop.
   - `{}`: no factory here. If the person ran the factory before, they should start it in that
     folder: starting in a new folder registers again, which retires the team's running
     orchestrator.
2. Tell the person the command, with the paths written out:

   ```bash
   cd <folder> && node "${CLAUDE_PLUGIN_ROOT}/scripts/factory.mjs" start
   ```

   To keep it running after the terminal closes, in tmux:

   ```bash
   tmux new -d -s factory -c <folder> 'node "${CLAUDE_PLUGIN_ROOT}/scripts/factory.mjs" start'
   ```

   (then `tmux attach -t factory` to watch it, `Ctrl-b d` to leave it running). From a Nrvo
   checkout, `npm run factory -- start --dir <folder>` does the same.
3. Tell them what the first run asks, on its terminal, never in this chat:
   - the Factory URL and a Factory personal access token, unless `FACTORY_URL` and
     `FACTORY_TOKEN` are set; it checks them and saves them in
     `~/.agent-factory/runner/credentials.json`. `factory.mjs login` replaces them.
   - the team, when they are in several (`--team <teamId>` skips the question);
   - whether the factory may mark its own clones as trusted in Claude Code
     (`--trust-clones yes|no` answers it without a terminal).

   It checks tmux, git, gh, Node 22.21+ or 24.5+ and, on Linux, bubblewrap and socat first, and
   lists anything missing with the install command.
4. Other commands: `factory.mjs status` (the leads; `/agent-factory:status` does the same here),
   `factory.mjs stop` (stops every lead and pauses the factory; `start` resumes it). `Ctrl-C`
   stops the program after the message it is handling; the leads keep running.

Never ask for the token in the chat, and never put it in a command you run or show.
