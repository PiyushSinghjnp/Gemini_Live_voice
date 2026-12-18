# Gemini Live codebase guide

Gemini Live is a Hermes plugin with two interfaces, one shared browser-side call engine, and a Python backend. Gemini handles live speech. Hermes handles chat turns, long-running work, and approvals. The plugin connects the two and keeps the call state in memory. Hermes owns persistent sessions.

## Runtime boundaries

```mermaid
flowchart LR
    D["Hermes Desktop"] --> E["Shared call engine"]
    W["Hermes dashboard tab"] --> E
    E <-->|"Audio, transcripts, function calls"| G["Gemini Live WebSocket"]
    E -->|"Session token, server tools, saved thread reads"| A["Plugin REST API"]
    A --> C["Python backend"]
    C -->|"Model list, token mint, optional command review"| GA["Gemini HTTP API"]
    C -->|"Profile settings, secrets, memory, session DB, tool registry"| H["Hermes"]
    E <-->|"Session RPC, events, steering, approvals"| H
```

- Desktop uses the Hermes SDK for gateway RPC, events, REST, focused chat, and composer submission. The dashboard uses the dashboard SDK for REST and opens its own Hermes JSON-RPC socket. The Gemini socket is separate from the Hermes gateway socket.
- Gemini receives the locked setup during token minting, then the renderer streams audio using the ephemeral token. The Python backend resolves the long-lived key through the active Hermes secret scope.
- The renderer may pass open-chat excerpts, thread summaries, MCP descriptions, and recent call history as session context. `share_chat_context` controls the open-chat excerpt in the system instruction. Thread previews, active tasks, MCP catalog, and reconnect history have their own inclusion rules. A voice-delegated Hermes turn can also receive a short voice transcript through `voice_context`.

## Entry points and configuration

| File | Responsibility |
| --- | --- |
| [plugin.yaml](../plugin.yaml) | Main plugin metadata, minimum Hermes version, supported host platforms, and the settings schema exposed in Hermes. |
| [__init__.py](../__init__.py) | Registers `hermes gemini-live-voice`. The default command is `doctor`, which checks the key, model list, and token mint. `models` supports `--all` and `--json`. Core imports are deferred until a subcommand runs. |
| [dashboard/manifest.json](../dashboard/manifest.json) | Dashboard tab registration, asset locations, and API entry point. |
| [dashboard/plugin_api.py](../dashboard/plugin_api.py) | FastAPI router mounted by Hermes under `/api/plugins/gemini-live-voice`. The module loads the core by file path and sends synchronous work to threads with `asyncio.to_thread`. The host mount supplies profile scope. |

| REST endpoint | Contract |
| --- | --- |
| `GET /status` | Reports configuration status, key source name, model, voice, persona, effective settings, picker options, agent name, and memory provider. |
| `GET /models?all=true` | Lists models from Gemini. Without the flag, it filters out non-conversational models. When the key is missing, the response has `ok: false` and an empty list. |
| `POST /session` | Accepts model, voice, persona, resumption handle, context, and the Search override. Returns the ephemeral token, socket URL, chosen settings, and tool routes. The missing-key response is HTTP 412. |
| `POST /tool` | Dispatches a named server tool with object arguments and optional context. Tool failures normally appear in `result.error`. A command policy refusal uses `result.refused` and names the layer that refused it. |
| `GET /thread/{session_id}?limit=N` | Returns a condensed saved transcript from the current profile. Missing or invalid thread IDs map to HTTP 404. |

## Python backend

- [glive_core.py](../glive_core.py) overlays type-matched Hermes settings on `DEFAULT_SETTINGS`. `agent_name` derives a display name from profile metadata and falls back to Hermes. `personas` merges the built-in styles with user-defined entries. Key lookup tries `GEMINI_LIVE_API_KEY`, `GEMINI_API_KEY`, then `GOOGLE_API_KEY` through Hermes.
- `list_live_models` paginates Google results, keeps models with `bidiGenerateContent`, and caches model rows by key fingerprint for ten minutes. `_google_request` is the shared HTTP transport and applies error-message scrubbing.
- `tool_catalog` defines function schemas and route categories. `build_system_instruction` assembles persona, profile name, voice policy, time, and bounded context. `build_setup` attaches audio configuration, voice activity detection, transcriptions, context compression, resumption, and optional Search. `create_session` validates overrides and mints a single-use token with a 30-minute expiry and a two-minute window to start the session.
- `recall_memory` ranks entries from `USER.md` and `MEMORY.md` by distinct keyword hits. When an external memory provider is active, it tells Gemini to ask Hermes to use that provider. `search_conversations` uses Hermes' `session_search` registry tool. `read_stored_thread` validates the ID, reads `SessionDB`, closes it in `finally`, and condenses messages for speech. The JavaScript engine has a corresponding `glCondense` for live history.
- Phone tool declarations depend on the mobile-device registry and paired-device grants. Calls filter properties, apply a wait budget and time-bucketed idempotency keys for writes, then translate registry status into pending, confirmed, or failed outcomes. The mobile plugin performs the device operation.
- `system_check` is off by default and maps check names to fixed commands or local Python functions. `run_readonly` is a separate opt-in feature. It passes the configured terminal workspace, current profile home, and a clipped transcript to [glive_shell.py](../glive_shell.py).
- `glive_shell.py` checks one parsed command against program, argument, and resolved-path rules. A Gemini reviewer then decides whether to allow it based on the recent transcript. Execution uses an argv list, a reduced environment, a subprocess timeout, and output clipping and redaction. POSIX adds CPU and file-size limits. Many supported commands and paths are POSIX-specific, and Windows uses a different execution branch.

## Shared call engine

[src/engine.js](../src/engine.js) is import-free because the build script inlines it into both host entry points. `createGeminiLiveEngine(env)` owns call state, sockets, timers, audio, tool routing, and Hermes delegation tracking. Both interfaces render from `snapshot()` and `subscribe()`. The top-level helpers cover PCM conversion, text clipping, transcription normalization, thread matching, and canvas geometry.

### Call lifecycle and audio

1. `start` resets call state, resumes the output context, and requests microphone access. It gathers chat context, threads, and the MCP catalog, then calls `connect`.
2. `mintSession` sends the selected model, voice, persona, and workspace context to `POST /session`. For Gemini 4 Live, the default, `openSocket` sends a setup frame containing the model and waits for `setupComplete`. Optional Duplex 1 uses a server-created Live Interaction with a scoped token. The client sends `interaction.connect`, waits for `interaction.connected` and streams PCM continuously. A Duplex quota error starts a fresh Gemini 4 Live session with transcript context and no command replay.
3. `startMic` uses a Web Audio ScriptProcessor and sends mono 16 kHz PCM while live and unmuted. It resamples when the browser chooses a different input rate. `playPcm` decodes 24 kHz PCM and schedules buffers on a shared playback timeline. Interruption flushes queued audio. The RMS and analyser readings drive the visual.
   During a reconnect, `queueMic` retains a short lead-in followed by speech and pauses, up to 240,000 samples per call. `drainMic` sends older audio first, preserving the sample rate and removing each block after the socket accepts it. Muting or ending a call clears the queue. Expired speech is discarded with a repeat prompt. Voice approvals require fresh live speech.
4. `handleFrame` handles resumption updates, rotation notices, tool calls, cancellations, transcripts, audio, and turn completion. `flushNotices` holds Hermes updates while Gemini is speaking or playing audio, and gives the user's speech priority for a bounded period. The follow-through guard nudges the model once when it promises an action without using a tool. Story continuation waits for playback and yields to interruptions, jobs, approvals, and pending notices.
5. `reconnect` uses a resumption handle when available and can fall back to a fresh token with a clipped conversation recap. `goAway` can wait for the current turn and playback within the service's deadline. When only playback remains, `prepareResume` can request the Gemini 4 token early. The token is used once for the same handle within 60 seconds. Persona and voice changes use a fresh setup. Quota recovery before the first audio reply retries once without Search on Gemini 4 Live. Mid-call quota and final policy closes surface an error.
6. `stop` and `fail` dispose active audio, socket, and tracking resources. The typed or spoken `end_call` intent can lead to a Gemini tool call that waits for a goodbye turn, while the UI's End call action calls `stop` directly. Ending a call stops tracking work in Hermes. Cancelling the work itself uses `session.interrupt`.

### Timed stories

- A request such as “Tell me a story for half an hour” creates an in-memory plan for the current call. The model receives initial planning instructions from `glive_core.py`. The renderer applies streamed user requests once at the start of the response.
- `glStorySeconds` parses common English durations and selected Hindi and Hinglish expressions. Restated limits replace earlier values. Adjacent descending units and explicit additions combine. `playPcm` counts scheduled audio seconds and `flushPlayback` subtracts unplayed audio. Silence between responses and reconnect delays do not consume the budget. Audio inside a response can include pauses and acknowledgments.
- `glStoryCue` estimates remaining words from transcribed words and audio time, starting at 135 WPM. Continuation cues wait for playback and guide the story toward a single resolution. An explicit ending within the last 5% (up to 60 seconds) is accepted. Even without an ending phrase, the engine skips another cue when at most 2% (up to 10 seconds) remains. After an explicit request for a final scene, a punctuated response with audio in the last 3% (up to 30 seconds) also ends the plan to avoid stacking closing lines. The engine lets the current turn finish. Exact duration and uninterrupted playback depend on the model and connection.
- For timed stories, `glStoryReplay` checks a rolling history for long matches of at least 40 words with at least 18 distinct words, ignoring case and punctuation. A match can prompt Gemini to move forward once per turn, with a 90-second audio cooldown. The detector cannot identify every paraphrase or retract speech already heard. Reading and intentional repetition requests bypass this check when recognized.
- Timed stories can start a planned reconnect while buffered speech finishes. A mid-sentence reconnect allows a short interval for Gemini to resume automatically. New model audio or transcription cancels the pending continuation.
- “Pause” retains the plan for “Continue”. “Stop” or a new topic clears it. “Keep narrating until I tell you to stop” requests open-ended episodes. A short-source clarification waits for a choice such as “Expand it”. Recognition of these phrases is heuristic.
- During narration, `storyInputText` holds streamed prefixes of “Please continue” when the microphone has been quiet for five seconds or is muted. An exact match is ignored as an unconfirmed caption. Other phrases pass through, including “Please stop”. Typed requests bypass this check. The microphone level is an estimate and can miss quiet voices or register noise.
- `checkCallHealth` watches for unanswered input or continuation cues. After 20 seconds with no reply and a quiet interval it can reconnect with recent context. Ordinary requests are never automatically resubmitted. A pending narration cue can be sent again until the response starts. Rapid reconnects use a fresh session with the latest 6,000 characters of context and a bounded retry count.
- For a real call check, request a 15-minute story and stop the test within 20 minutes including connection time, note any early ending, listen through a reconnect, and check that a subsequent ordinary question gets a single answer. Offline tests simulate playback and cannot verify live pacing.

### Tools, delegation, and threads

| Area | Implementation |
| --- | --- |
| Tool dispatch | `runTool` uses the latest session's route table to send server tools to REST or invoke `CLIENT_TOOLS` for renderer and call controls. It records activity, bounds the result, and responds using Gemini's tool call ID. Cancellation currently suppresses the reply once the handler returns. |
| Background work | `ask_hermes` resolves the destination, checks whether the session is busy, records the history baseline, submits through the Desktop composer or `prompt.submit`, then creates a delegation tracker. Fresh-session submission uses the request as the initial message. Existing-session RPC submission can include recent call context. |
| Tracking | `startTracking` consumes Hermes `message.start`, `message.delta`, `tool.start`, and `message.complete` events for the target session. The polling fallback checks live status and looks for matching messages after the baseline. `finishDelegation` updates the activity view and queues a spoken briefing. |
| Thread identities | `refreshThreads` combines active sessions, saved sessions, and profiles with canonical bot chats. Rows carry UI IDs, live IDs, and stored IDs. Normalization and reference matching annotate duplicates and return candidates for ambiguous matches. Stored-thread inspection uses REST if live history is unavailable. Same-profile stored sessions can be resumed for steering. |
| Routing | `effectiveTarget` describes the current selection, running task, open chat, or last task. `taskTarget` chooses the actual target for a delegation. `message_thread` and `steer_hermes` use their own logic to steer running work or start a follow-up. A pinned target and a different running job require clarification in the implicit `message_thread` path. |
| Approval | Work trackers poll `approval.pending`. The engine surfaces the request and forwards the user's choice to `approval.respond`. Voice approval is opt-in and matches the microphone transcript. Desktop can also acknowledge an answer already handled by the AirPods Approvals plugin. The model's function catalog has no approval response tool. |
| MCP and subagents | MCP discovery queries `tools.show` and `mcp.servers.status`. `use_mcp_tool` builds a Hermes turn requesting one named tool, so Hermes handles invocation and approvals. Subagent inspection and steering use `subagent.list`, `subagent.tail`, and `subagent.steer`. |
| Orb | `glCreateOrb` draws one persistent field of dots. The sphere reacts to audio levels and the work animation reacts to tool names and refusal status. Test the canvas helper for geometry changes and check both host wrappers for layout or reduced-motion changes. |

## Interfaces and build outputs

- [src/desktop.js](../src/desktop.js) registers the composer entry, live bar, status chip, console, sidebar, and palette commands. `getEngine` adapts Hermes host APIs and publishes snapshots to atoms. `chatContext` reads the focused session and `publishCall` broadcasts state to AirPods Approvals. `Threads` adds Desktop navigation alongside inspection, target selection, steering, and stop.
- [src/dashboard.js](../src/dashboard.js) registers the page through the dashboard SDK. `createRpc` owns JSON-RPC IDs, pending promises, event subscribers, and reconnect backoff for the Hermes gateway. The engine's dashboard adapter has no focused Desktop chat or composer. The tab renders approval buttons for pending approvals it can poll, while its socket does not advertise support for server-initiated RPC requests. Hermes-side behavior for those requests needs a host integration check.
- [src/ui.css](../src/ui.css) shares theme variables, page and picker layout, transcript, activity cards, thread controls, and Desktop call-bar styles. Visual changes often touch both CSS selectors and each host's React markup.
- [scripts/build.py](../scripts/build.py) inlines the engine into [desktop/plugin.js](../desktop/plugin.js) and [dashboard/dist/index.js](../dashboard/dist/index.js). It embeds CSS in the Desktop file and copies it to [dashboard/dist/style.css](../dashboard/dist/style.css). These three generated files are shipped runtime assets. Edit the source templates and regenerate them together.

## Upstream integration and repository tooling

- [Catalog template](../upstream/catalog-entry.yaml) and [submission checklist](../upstream/CATALOG_PR.md).
- [scripts/update_metrics.py](../scripts/update_metrics.py) is independent of the voice runtime. It fetches repository, clone, view, and referrer data, merges traffic by UTC calendar day, and writes JSON history, CSV, an SVG chart, and a Markdown summary. Daily traffic uses the maximum observed count so partial snapshots cannot shrink a day's totals.

- [README.md](../README.md), [docs/MAC_SETUP.md](MAC_SETUP.md), and [docs/UNINSTALL.md](UNINSTALL.md) cover installation, host integration, user-visible settings, manual tests, and removal. The files in [docs/assets](assets) illustrate calls in the documentation.

## Where to change common behavior

| Change | Start here | Verify alongside it |
| --- | --- | --- |
| Model, voice, or persona default | `plugin.yaml`, `glive_core.py` | Desktop and dashboard picker fallbacks, engine quota fallback if relevant, README, and Python default assertions. |
| Call phrasing or persona | `PERSONAS`, `_POLICY`, `build_system_instruction`, or the relevant notice in `src/engine.js` | Tool descriptions and runtime guards that actually enforce the behavior. |
| Add or change a voice function | `tool_catalog` in `glive_core.py` | Route handler in `CLIENT_TOOLS` or `run_server_tool`, activity label, argument summary, response shape, and setting gates. |
| Audio lag, interruption, mute, reconnect | `startMic`, `playPcm`, `handleFrame`, `flushNotices`, and lifecycle functions in `src/engine.js` | Engine socket, audio, and timer tests. Test real devices separately for permission and audio issues. |
| Wrong thread, duplicate job, or lost progress | `refreshThreads`, `resolveThreadRef`, `taskTarget`, `startTracking`, and the action's own handler | Explicit ID, spoken title, running task, pinned target, saved session, and both host submission paths. |
| Layout, controls, or interaction | `src/desktop.js`, `src/dashboard.js`, `src/ui.css` | Both hosts, then regenerate the shipped files. |
| Host voice picker | Desktop `register` | Both supported and fallback registration paths. |

## Regression checks

- End a call while microphone permission is pending. A late grant should release its stream. Recheck mute after a timed pause and start another call before a prior goodbye finishes.
- Test parallel requests in the same and different chats, a completion before submission returns, and a failed new session. Confirm each approval card responds only to its own request.
- Switch profiles during a call. Check that the call ends and the previous target and thread list disappear. Exercise a gateway reconnect with an outstanding request.
- Test a long narration across reconnects, interrupt queued playback and verify the remaining duration. Check normal questions and quiet speech with the actual microphone.
- Run the backend tests on the host OS. Windows uses native checks for supported options. Unix-only tools and symlink privileges vary by host.

## Tests and review baseline

- [tests/engine.test.mjs](../tests/engine.test.mjs) executes the source engine with fake WebSocket and gateway implementations. [tests/fakes.mjs](../tests/fakes.mjs) supplies fake browser APIs and loads the import-free source.
- [tests/live_engine.mjs](../tests/live_engine.mjs) is the optional integration harness. It exercises real Gemini tokens, audio replies, and a server tool with a simulated microphone and gateway. It needs a working Hermes runtime and a configured Gemini key. It was outside the offline verification run.
- [tests/test_core.py](../tests/test_core.py) covers key scoping, token constraints, settings, model filtering, memory, workspace grounding, and phone tool contracts. [tests/test_api.py](../tests/test_api.py) mounts the router on a test FastAPI app. [tests/test_shell.py](../tests/test_shell.py) covers program and path rules, reviewer decisions, result limits, and execution behavior. [tests/conftest.py](../tests/conftest.py) binds a temporary profile using Hermes' real secret scope.
- [pytest.ini](../pytest.ini) configures Python test discovery and import mode. [scripts/test.sh](../scripts/test.sh) performs the freshness check, runs Python tests through Hermes' own interpreter and bootstrap, and runs the JavaScript engine suite.

For a source change, regenerate and verify the artifacts, then run the engine suite. For Python or Hermes integration changes, use the Hermes environment and the full wrapper.

```text
python scripts/build.py
python scripts/build.py --check
node tests/engine.test.mjs
bash scripts/test.sh
```
