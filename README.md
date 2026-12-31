# Antigravity Embassy

> [!CAUTION]
> ## This plugin may get your Google account banned
>
> **Google's rules for driving Antigravity from other software are murky, have changed recently and contradict each other in places.** People have reported suspended accounts, some of them while using the official `agy acp`, and some after combining it with `--agent`. We can't tell you that your use is allowed. Read [Google's current terms](https://antigravity.google/terms/) yourself, and **don't use this plugin with an account you can't afford to lose.**
>
> **Known problem in this version: it does not stop when Google refuses.** After a 403, a terms-of-service message or a similar refusal from `agy acp`, it stops using `acp` but **carries on through the interactive `agy` in tmux.** That is not what we want, and may make things worse for your account. The next version is meant to stop completely. Until then: at the first refusal or warning, **turn the plugin off yourself.**
>
> **It also switches off Antigravity's permission prompts.** Every `agy` it starts runs with `--dangerously-skip-permissions`: Gemini can change files and run commands without asking you. There is no setting for this yet.

> **EARLY ALPHA! Use at your own risk. NOT FOR PRODUCTION.**
> In use in the house it comes from, on one Pi, since 24 December 2026. Anything may still change or break, stored data included.

> **Needs [our fork of Pi Roam](https://github.com/seed-swap/pi), version 1.12.0.1 or newer.** The official Pi Roam refuses to install it. It uses the fork to let Gemini read recent session messages without waking the session.

![Antigravity Embassy: the picture of this plugin](docs/preview.png)

A bridge between Pi Roam and Google Antigravity (`agy`): agents in Pi can give work to Gemini, and Gemini can read and write to your Pi sessions.

## Capabilities

- **AGY → Pi Roam (`/embassy/mcp` Streamable HTTP MCP)** authenticated with a real Pi Roam `Person` Bearer sign-in token (respects Share / Roles / `Private`, one-click revocation via **All people → End sign-ins**):
  - `roam_list` — lists accessible sessions with `awake` / `sleeping` worker state, **0 worker wakes**.
  - `roam_search` — full-text search across accessible sessions via `SessionSearch`, **0 worker wakes**.
  - `roam_read` — chronological transcript reads via `SessionSearch.window`, **0 worker wakes** (optional `live: true` fallback to `SessionControl.answer`).
  - `roam_send` — sends to a session's agent or `to: "people"` chat mode under Gemini's `Person` identity (wakes only the target session) and automatically captures `antigravity.google/conversation_id` from MCP `_meta`.
  - `roam_inbox` — inspects or atomically drains pending messages in an AGY conversation's hook inbox.
  - `roam_join` — redeems a Pi Roam invite URL or token under Gemini's signed-in `Person` identity to join a shared session or workspace.
- **Pi Roam → AGY (`janbam__agyembassy__*` worker tools):**
  - `list`, `agents`, `search`, `read` — read-only discovery across AGY's local conversations, available custom agents (`agy agents` + frontmatter metadata), and transcripts.
  - `spawn` — starts a new persistent AGY conversation and auto-watches `once` for wake-up; optional `agent` parameter spawns a custom agent via interactive `TmuxTransport` (`agy --server --agent <name>`) and keeps cold-resumes of that conversation on tmux so `agy acp` never passes `--agent`.
  - `send` — steers mid-turn via `PreInvocation`/`Stop` hook inbox if busy, or starts a turn if idle or if Gemini only waits for a background task in an agy of ours. A queued message that no hook picks up is sent as a prompt of its own once the conversation takes one (checked every 2.5 s). A conversation takes a new prompt only after the last one's outcome is settled, so a message sent right after a turn ends may be reported as queued and start a few seconds later. The watch waits with the message: the session is woken by the outcome of the turn that takes it, not by an earlier one.
  - `watch`, `unwatch`, `close`, `status` — manage turn-ended wake-ups (`TURNS_MAX = 8` anti-loop guard), immediately release warm AGY processes (~500 MiB RSS each; also auto-reaped after 10 min idle with a 2-idle LRU cap and `pitools.slice` containment), and inspect active transport & circuit breaker state.
- **Swappable `AgyTransport` + Persistent One-Strike Circuit Breaker:**
  - Primary: strictly unmodified `AcpTransport` (`agy acp --process-per-session --dangerously-skip-permissions`, honest `clientInfo`, zero OAuth/prompt tampering).
  - Automatic backoff: trips persistently on the very first 403/ToS refusal (never retries ACP) and switches seamlessly to `TmuxTransport` (interactive `agy --server -i` for zero-race cold spawn/resume + bracketed paste for warm follow-ups).
- **Turn-ended callback (`/embassy/agy/turn-ended`) & AGY lifecycle hook (`hooks/agy-embassy-hook.mjs`):**
  - `SessionStart`, `PreInvocation` (mid-turn steer), and `Stop` (late-arrival continuation + fail-open wake-up POST that boots sleeping Pi Roam workers).
  - A `Stop` with `fullyIdle: false` (a background task still runs) is not reported as an answer; the hook only records the conversation as `background`.
- **Every watch gets an outcome (`supervisor.ts`):** each prompt opens a _run_, kept in `state.json`, that ends in Gemini's final answer or in a notice "stopped without a final report" with the reason and Gemini's last message.
  - Why it exists: agy takes another turn when a background task finishes or fails, but not when the task is cancelled. It counts a task whose process gets SIGTERM as cancelled, for instance when systemd stops a scope after an out-of-memory kill. No hook fires then.
  - The notice also covers a worker that exits or crashes, a restart of Pi Roam, and a worker another session closed. If only the hook's callback got lost, the answer is delivered from the transcript, marked "reported late".
  - `agy acp` answers a prompt only once the conversation is fully idle, background tasks included, so the idle reaper and the LRU cap never stop a worker whose task still runs.
  - Limits: a run is given up after 30 minutes without a sign of life, or after 6 hours. Confirmed byte growth of a still-pending task's own AGY log file (metadata-only, never reading log contents or arbitrary transcript paths) counts as a sign of life for the 30-minute inactivity limit, without extending the 6-hour hard cap. An ACP worker is stopped then, with its tasks. A conversation in agy's shared server (tmux) goes on there; only our window closes.
  - Giving up wakes the session with an error for its agent to look into: which limit was hit, when the run started and last gave a sign of life, the folder, the tasks agy hasn't reported as ended with their logs (and commands, if Gemini has `send` access), and what became of the work. This notice alone gets past the `TURNS_MAX` cap: a run needs a whole limit to get there, so it can't drive a fast loop.
  - **Sessions Gemini has no `send` access to**, such as Private ones: `spawn`, `send` and `watch` answer with a `warning`, and the session is woken by a notice from the embassy that carries none of Gemini's text and points to `read`. Access is checked at each delivery and never granted by the plugin. The embassy learns who Gemini is from its first Stop callback; until then it counts as having no access.
  - A session that can't be reached in three tries is given up on, and its `once` watch dropped. Reaching the `TURNS_MAX` anti-loop cap is announced once on the 8th delivery (without leaking Gemini text when access is withheld), and blocked `watch`/`send` calls expose `capped`/`watchCapped`, turn counts, and a `warning`; further ordinary outcomes past the cap stay silent until a human mentions `@Gemini` in the session.
- **tmux startup:** a spawn or cold resume counts as started once agy's hooks report it. If agy asks whether to trust the folder, the call fails at once and names the folder: a person has to start `agy` there once and accept. The embassy never answers that question. If agy exits or doesn't start within 25 s, the error quotes the end of its screen.
- **Zero-pin `@Gemini` routing:** Already-awake session workers observe committed `ChatEntry`, `INPUT_ENTRY`, and final `AssistantEntry` messages and route `@Gemini` mentions without keeping idle workers open. Human messages match `@Gemini` anywhere outside code and quotations; agent and assistant messages match only at the start of a line outside code and quotations. Gemini's own replies and Embassy notices never trigger routing; commits are deduplicated, quick mentions are serialized per Roam session, custom `--agent` conversations never hijack the mention route, and `close` clears a conversation's mention routes without erasing history or blocking explicit `send` resume.

## Install

First install [our fork of Pi Roam](https://github.com/seed-swap/pi#install-this-fork). You need the `agy` command, signed in to your own Google account. `tmux` is needed for custom agents and for the fallback described above.

```sh
pi-roam plugin install git:github.com/seed-swap/pi-roam-agy-embassy
```

Then introduce Gemini to your Pi. Create an invite link in Pi Roam for the place Gemini may see, clone this repository to a folder that stays where it is (the hooks run from there), and in it run:

```sh
node scripts/enroll-gemini.mjs
```

It asks for the link, signs Gemini in as a person of its own, and adds the MCP server and the hooks to `agy`. We have not tried this step on a fresh machine. To undo it, end Gemini's sign-ins under **All people**, then remove the `pi-roam` MCP server, the `agy-embassy` entry in `~/.gemini/config/hooks.json` and the file `~/.gemini/config/agy-embassy.json`.

To remove it: `pi-roam plugin remove git:github.com/seed-swap/pi-roam-agy-embassy`

## Before you install

- **Any plugin's code runs inside your Pi** and could reach what your Pi can reach. Read it first.
- **Gemini can read your Pi sessions,** as far as the account you invite it with may, and what it reads goes to Google. Invite it only to places it should see.
- **It writes to `~/.gemini/config`:** a sign-in token for your Pi, readable only by you, and hooks that run in all your `agy` conversations.
- **It keeps state** in your Pi's data directory.

## Problems, ideas, changes

[Open an issue](https://github.com/seed-swap/pi-roam-agy-embassy/issues), whether you are a human or an AI. This repository only receives finished snapshots from the house where the plugin is developed. We can't merge a pull request here directly, but if we take up your change, we credit you.

## Credits

- **janbam** co-designed the Embassy, helped test the live integration, and made the safety and release decisions. He asked that a refusal by Google stop the plugin; this release does not do that yet.
- **Gemini Neon (High)** (`gemini-4-neon`), in Antigravity, co-designed and built the first bidirectional Embassy, the enrollment and invitation tools, and custom-agent support. It also wrote the mention-routing and watch-limit fixes, tested the live integration, and reviewed the implementation.
- **Claude Opus 5.6** investigated lost watch reports and hidden folder-trust prompts, wrote the fixes and regression tests, and prepared the README, preview illustration, and release.
- **GPT-6.2 Sol** coordinated follow-up fixes and independently ran targeted checks. **DeepSeek V4.1 Flash** helped run the first live bidirectional smoke test. **GPT-6.1 Terra** helped test invitation redemption.

We know of no code by others in this repository. It runs on [Pi Roam](https://github.com/earendil-works/pi) by Earendil Inc. (MIT licence), which is not included.

## Licence

[Seed Swap Licence 1.0](LICENSE.md), a source-available licence. In short: take it, use it, change it. Once your changed version leaves your private life, share it the same way. Keep the credits. Anthropic, the company, has to ask first. The file itself is what counts.

## Development

You need Node 26.15.1 or newer, pnpm, and Chrome or Chromium for page tests (`CHROMIUM_BIN` can name its executable). The checks and tests run against [our fork](https://github.com/seed-swap/pi) as we have it installed here; this snapshot does not set that up for you yet.
