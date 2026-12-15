# Gemini Live Voice for Hermes

Maintained by [PiyushSinghjnp](https://github.com/PiyushSinghjnp). Derived from
[gemini-live](https://github.com/cineglobe/hermes-gemini-live) by cineglobe under the MIT license.

Ask for a 15-minute story in English or Hindi. The plugin estimates the word count,
tracks audio duration and prompts Gemini to continue when a story ends early.
It checks for repeated passages and tries to resume after connection drops.
Duration is approximate and reconnects can cause pauses. Microphone filtering
reduces false interruptions but cannot identify a particular speaker.

Full-duplex voice calls with your Hermes agent, powered by the Gemini Live API. Talk naturally,
interrupt any time, and let the voice hand real work to Hermes while you keep talking. It can watch
and steer your other threads, bot chats and subagents, recall your memory, check the server, and
tell you when the work is done.

Bring your own Gemini API key. Works in **Hermes Desktop** and the **web dashboard**.

By default, the voice takes the name of the profile you start the call from: its display name, then its bot name, then its profile name, then Hermes. The transcript, status and activity use that name too, and the voice treats background work as itself.

## What the voice can do

| Area | Tools | Notes |
|---|---|---|
| Delegate | `ask_hermes`, `check_hermes`, `cancel_hermes` | Hands a self-contained request to your real Hermes agent (all its tools, skills and approvals). Progress is live; the result is spoken when you go quiet. A running job is never interrupted or piled onto: a change of mind steers it, and anything else waits. |
| Threads & bots | `list_threads`, `select_thread`, `read_thread`, `message_thread`, `stop_thread` | Concise overview of running threads, recent chats and Bot Mode chats with recognizable titles, status and recency. `select_thread` switches the target thread for follow-ups (also visible and selectable in the UI). Supports spoken references and asks for clarification when multiple threads match. `message_thread` steers a running turn or starts one on an idle thread; changes other threads only when you ask. |
| Subagents | `list_subagents`, `steer_subagent` | Goal, status and latest output of each subagent; steer one without stopping it. |
| Your setup | `agents_overview` | Every profile/bot: name, description, **model and provider** (e.g. `openai-codex` = ChatGPT subscription login), skill count, latest bot-chat activity. Never keys or credentials. |
| MCP | `list_mcp_tools`, `use_mcp_tool` (on by default) | The voice is told which MCP servers and tools this profile has, and can use them. Each use runs as a one-tool Hermes turn, so Hermes' MCP trust, credentials and approvals still apply. |
| iPhone | `mobile_alarm_create`, `mobile_timer_start`, `mobile_alarms_list`, `mobile_alarm_cancel`, `mobile_reminder_create`, `mobile_reminders_list`, `mobile_reminder_complete`, `mobile_request_result` (on by default) | Alarms, timers and reminders straight from the voice, without a Hermes turn. Needs the `hermes-mobile-device-access` plugin and a paired iPhone, and each tool appears only when the Hermes Agent app has granted that access. The voice says it's done only once the phone confirms. A sleeping phone can take a while or miss the request, and the voice says it's waiting rather than guessing. Everything else on the phone goes through `ask_hermes`. |
| Memory | `recall_memory`, `search_conversations` | Hermes' built-in memory and session search directly. An external provider (Honcho, Hindsight…) is searched through a Hermes turn, so its credentials stay with Hermes. |
| The server | `run_readonly` (opt-in), `system_check` (opt-in) | See [Read-only commands](#read-only-commands). |
| Web | Google Search grounding | Quick facts without a Hermes turn. Can be turned off. |
| The call | `end_call`, `pause_listening`, `switch_persona`, `change_voice` | Personas: Hermes, Concise, Coach, Briefing, plus your own. |

Reliability built in: session resumption across Gemini's socket rotation, quota/policy closes end
the call with a next step instead of looping, updates never talk over the model, steady background
noise can't hold an update back for more than ~8 s, and if the model *says* it will do something
without calling the tool, it is nudged once to follow through.

## Where work runs

The voice decides where each task runs. Work related to the chat you started the call from goes in that chat, and unrelated work starts a new session. A follow-up stays with the last task, and a change of mind while it runs steers it. If it can't tell, it asks you.

## Approvals on a call

When a job needs permission, the voice tells you what it wants to do and Approve and Deny buttons appear on the call. Hermes' approval system still decides what needs asking, and the voice model has no way to answer. Turn on `voice_approval` to answer hands-free by saying "approve" or "deny": the plugin matches your whole utterance on the microphone transcript, ignores it while the voice is speaking, and approves once only. Use headphones with it. Voice approval requires recent microphone activity and a single pending approval. It cannot verify who spoke. Leave it disabled in shared spaces and use the approval card. Switching Desktop profiles ends the call and clears its chat selection.

With the AirPods Approvals plugin installed, you can also nod to approve or shake your head to deny. The voice asks the question, AirPods Approvals stays quiet and only listens for the gesture, and the voice confirms the answer. Hermes still gets each answer once, from whichever way you gave it.

## Read-only commands

`run_readonly` lets the voice answer "is the backup container up?" or "what do the last log lines
say?" directly. A command runs only if **every** layer agrees, and each layer can only refuse:

1. **Hard rules (code).** An allow-list of programs and sub-commands (`df`, `du`, `free`, `ps`,
   `ls`, `cat`/`head`/`tail`, non-recursive `grep`, bounded `find`, `git status/log/diff`,
   `docker ps/logs`, `systemctl status`, `journalctl`, `ss`, `ip`, `tailscale status`…). No shell
   syntax at all (pipes, redirects, chaining, `$`, backticks), no `sudo`, no `env`, no interpreters,
   no `-exec`/`-delete`, no `docker inspect/exec`. File paths, resolved through symlinks, must
   sit inside an allow-listed root: the workspace folder set in `terminal.cwd`, `/var/log`, and a
   few plain system files such as `/etc/hostname`, `/etc/os-release` and `/proc/meminfo`. Without
   a workspace folder only `/var/log` and those files are readable. Dot-files and dot-directories
   (so `~/.config`, `~/.ssh`, shell history and `.env`), the whole Hermes home and known secret
   names are refused even inside those roots.
2. **Safety review.** A Gemini model (default `gemini-3.5-flash-lite`, your key) sees the command
   *and the recent call transcript*, so it can refuse something risky or something you did not
   actually ask for. Server safety comes first. Transcript text is treated as data, so a
   prompt-injection line read aloud is refused. If the review fails or is unclear, nothing runs.
3. **Contained run.** No shell, a minimal environment (no inherited secrets), no stdin, a 10 s
   timeout, CPU and file-size limits on POSIX, and redacted, capped output.

Anything that changes the machine goes to Hermes (`ask_hermes`) and its normal approval flow. The iPhone tools are the one direct write the voice has, limited to the phone's alarms, timers and reminders and to what the app allows.

The other routes to Hermes (`ask_hermes`, `message_thread`, `steer_subagent`, `use_mcp_tool`) refuse requests to read or reveal `.env` files, keys, tokens, passwords and credentials, and the voice is told not to offer a way around that. This is a text check on what the voice sends, so treat it as a strong guard rather than a sandbox: Hermes itself keeps its normal file access and approvals.

## Install from GitHub

Requires Hermes 0.22.5 or later. The Marketplace entry for `gemini-live` installs
the original project. If switching, end any calls and disable that plugin in
the profile and Desktop first. The new ID has separate preferences. Review the
sharing and tool defaults before calling and reapply your preferred settings.

```bash
hermes plugins install PiyushSinghjnp/Gemini_Live_voice --enable
```

Set your [Gemini API key](https://aistudio.google.com/apikey) in Settings → Plugins →
Gemini Live Voice. Restart Desktop or refresh the dashboard. Run
`hermes gemini-live-voice doctor` to check connectivity.

A free Gemini API key works, within Google's free-tier limits. If a new call is over quota before Gemini speaks, it retries without Google Search and then on `gemini-2.5-flash-native-audio-latest`, and says so in the transcript.

`GEMINI_API_KEY` / `GOOGLE_API_KEY` are used if `GEMINI_LIVE_API_KEY` is not set. The key stays on
the Hermes backend: the browser only ever gets a single-use, 30-minute ephemeral token whose model,
voice, instructions and tools are locked server-side.

### Where it shows up

- **Desktop:** in the composer's voice-engine picker as **Gemini Live Voice**, next to the built-in
  engines, when your Desktop has the `composer.voiceEngines` area. The start-voice
  button then starts a Gemini Live call. On older Desktop builds it adds its own call button. Also:
  a **Gemini Live Voice** page in the sidebar (call screen, transcript, activity, threads), a status-bar
  chip during a call, and palette commands (*Gemini Live Voice: Start voice call*, *End call*, *Toggle mute*).
- **Web dashboard:** a **Gemini Live Voice** tab with the same call screen.

### Settings (`plugins.entries.gemini-live-voice.settings`, or Settings → Plugins)

| Key | Default | |
|---|---|---|
| `model` | `gemini-3.8-live` | Any Live model your key can use; the call screen lists them. |
| `voice` / `persona` | `Laomedeia` / `hermes` | Changeable mid-call. |
| `use_profile_name` | on | Turn off to use Hermes as the spoken name. |
| `custom_instructions`, `custom_personas` | — | Your own style rules and personas. |
| `google_search`, `thread_control`, `share_chat_context`, `mcp_tools`, `phone_tools` | on | `phone_tools` does nothing without a paired iPhone. |
| `system_checks`, `readonly_shell` | **off** | Server access is opt-in. |
| `readonly_reviewer_model` | `gemini-3.5-flash-lite` | The safety reviewer. |
| `turn_detection` | `balanced` | `patient` / `balanced` / `snappy`. |

## Guides

- [Setup and switching profiles](docs/MAC_SETUP.md)
- [Uninstall or switch back](docs/UNINSTALL.md)
- [Architecture and tests](docs/CODEBASE_GUIDE.md)
- [Marketplace submission requirements](upstream/CATALOG_PR.md)

## What this plugin does on your machine

- **Network:** calls Google's Gemini API (`generativelanguage.googleapis.com`) with your key, from the Hermes backend, and your call audio and the instructions for the call go to Google over a browser WebSocket. It sends a recent call transcript to the safety reviewer model when `run_readonly` is on. Google Search grounding is on by default. Gemini receives tool results, shared chat context and, with thread control enabled, thread summaries and task requests. Google may use free-tier data for product improvement.
- **Reads outside its own data:** the profile's display name from `profile.yaml`, Hermes' built-in memory notes, session history and thread list, the open chat's title and latest messages (`share_chat_context`), profile names and models, and the MCP tool list. Never credentials.
- **Shell commands:** only with `readonly_shell` or `system_checks` turned on, which are off by default. These run on the Hermes host under the layers above, not through Hermes' approval prompts, because they can't change anything. Anything that changes the machine goes through Hermes.
- **Credentials:** your key is read through Hermes' secret scope. The browser only receives a single-use ephemeral token.
- **Background processes and telemetry:** none.

## Development

```
glive_core.py         backend: settings, key, model list, token mint, tool catalog, memory, server tools
glive_shell.py        run_readonly: rules → review → contained run
dashboard/plugin_api.py  REST routes at /api/plugins/gemini-live-voice (shared by Desktop and dashboard)
src/engine.js         the call engine (audio, Gemini Live socket, tool router, delegation) — no imports
src/desktop.js        Desktop shell        src/dashboard.js  dashboard shell        src/ui.css  styles
scripts/build.py      inlines the engine/CSS into desktop/plugin.js and dashboard/dist/ (--check for CI)
upstream/             community catalog template and submission checklist
```

```bash
python scripts/build.py            # regenerate the bundles after editing src/
scripts/test.sh                    # Python + engine tests with Hermes' own interpreter (never starts a server)
GLIVE_LIVE=1 GLIVE_HOME=<a hermes home with a key> node tests/engine.test.mjs   # real Gemini Live calls
```

If the Hermes CLI lacks `--print-runtime-command`, set both `GLIVE_PYTHON` to the interpreter path and `GLIVE_AGENT_ROOT` to the directory containing `hermes_bootstrap.py`. Use `GLIVE_SITE_PACKAGES` for a separate dependency directory and `PYTEST_EXTRA_PATH` if pytest is installed separately. The optional live test uses real API quota. Use a disposable profile with the Bluebird test data.

Never start a second `hermes serve`/`hermes dashboard` on a machine whose Hermes backend runs as a
service while testing: a new backend can reap the running one as an orphan. The tests above never do.

## License

[MIT](LICENSE). Original work © 2026 cineglobe. Modifications © 2026 PiyushSinghjnp.
