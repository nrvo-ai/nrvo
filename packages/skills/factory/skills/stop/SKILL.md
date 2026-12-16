---
name: stop
description: Stops every agent factory lead running on this machine - each one commits and pushes its work in progress, comments on its PR and exits, while its card stays where it is - and pauses the orchestrator's relaunches and new claims until the factory is started again. Use when the person asks to stop, halt or shut down the factory or all its leads, or types /agent-factory:stop. Not for one lead's card (move or remove it on the board), and not for listing leads (use status).
---

# Stop the factory's leads

1. Find the orchestrator's folder `ORC`: this session's working folder (`pwd`) when
   `node "${CLAUDE_PLUGIN_ROOT}/scripts/orchestrator-state.mjs" <that folder>` prints
   `"role":"orchestrator"`. Otherwise ask the person for the folder where they run the factory
   (`factory.mjs start`). Never open `.claude/agent-factory.local.md` itself: it holds the
   orchestrator's key, and the script prints everything but the key.
2. Run:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/stop.mjs" <ORC>
   ```

   For each lead whose tmux session is running, it sets `status: stopping` in the lead's state
   file and types `Ctrl-C` and a stop prompt into its session. It also marks the orchestrator
   stopped, so it relaunches no lead and claims no card. Leads already `done` or `parked` are left
   alone. It prints `Stopped <n> leads.`, the leads that weren't running, and a
   `Could not stop <feature>: <error>` line for each it failed on (the others are still stopped).
3. Tell the person, in a few lines:
   - how many leads were stopped, which weren't running, and any it could not stop (with the error);
   - each stopped lead commits its work in progress, pushes it, comments on its PR and closes its
     tmux session within a minute or two; `/agent-factory:status` shows `tmux:gone` once it has;
   - the cards stay in their lanes; the factory program keeps running but starts nothing; starting
     it again (`factory.mjs start` in `ORC`, after `Ctrl-C`) resumes every lead and takes cards
     again (`/agent-factory:orchestrate` shows the command).

Do nothing else: no Factory tool calls, no git, no tmux commands of your own.
