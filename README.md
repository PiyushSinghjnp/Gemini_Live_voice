<div align="center">

# Gemini Live Voice for Hermes

**Talk to your agent, interrupt with a follow-up, and hear back when the work is done.**

Hermes Desktop · Web dashboard · Windows, macOS and Linux

[Quick start](#quick-start) &nbsp; · &nbsp; [Try a call](#try-a-call) &nbsp; · &nbsp; [Voice settings](#voice-settings) &nbsp; · &nbsp; [Privacy](#privacy-and-permissions) &nbsp; · &nbsp; [Troubleshooting](#troubleshooting)

</div>

> **You** &nbsp; “Explain database transactions in Hinglish. Use a bank transfer as the example.”
>
> **You, halfway through** &nbsp; “Wait, what happens if the money leaves my account but never reaches theirs?”
>
> **You** &nbsp; “Ask Hermes to make five practice questions about that. While it works, walk me through rollback.”

Gemini handles the live conversation. Hermes handles the work using your profile’s tools, memory and approvals. You can keep talking while a task runs, check its progress, or change the instructions mid-task.

<a id="install-from-github"></a>

## Quick start

You’ll need **Hermes 0.22.5 or later**, a microphone and a [Gemini API key](https://aistudio.google.com/apikey) with access to Gemini 4 Live. Calls use your Google API quota.

> [!IMPORTANT]
> **Switching from `gemini-live`?** End any active calls and disable the original plugin in your profile and Desktop first. This edition uses `gemini-live-voice` and starts with separate settings. Review [sharing defaults](#privacy-and-permissions) before your first call.

**1. Install from GitHub** in the Hermes profile you want to talk to.

```sh
hermes plugins install PiyushSinghjnp/Gemini_Live_voice --enable
```

**2. Connect Gemini.** Open **Settings → Plugins → Gemini Live Voice** and enter your key. If the profile already has `GEMINI_LIVE_API_KEY`, `GEMINI_API_KEY` or `GOOGLE_API_KEY`, you can use it as is.

**3. Start talking.** Restart Desktop or refresh the dashboard. Open **Gemini Live Voice** in the Desktop sidebar or dashboard tab. Choose your voice and persona, select **Start call**, and allow microphone access.

## Try a call

| Say this | What to look for |
| --- | --- |
| “Hey Hermes, what’s going on?” | Expect a casual greeting. To check on work, ask “What’s going on with my active tasks?” |
| “Tell me a 15-minute mystery set on an overnight train. Save the reveal for the last scene.” | The narrator plans around your requested duration and checks for repeated passages. |
| “Quiz me on SQL joins. Ask one question at a time and wait for my answer.” | Interrupt for a hint, ask for another example, or switch to the Coach persona. |
| “Ask Hermes to review the project README and suggest three improvements.” | Follow the task in **Activity** while you keep talking. |
| “Which jobs are still running? Give me an update on the documentation review.” | Open **Threads** to check progress or choose where follow-ups go. |
| “What did we decide about the database migration last time?” | Hermes can search past conversations and recall saved memory. |

### Longer stories

Give Gemini a **duration**, a **setting** and a **pacing cue**. For example, “Tell me a 20-minute adventure in Hindi. Start slowly, then pick up the pace when the storm arrives.”

The plugin estimates a word budget, tracks generated audio duration and prompts Gemini to continue if it wraps up early. It also checks for repeated passages and tries to resume after a connection drops. Timing is approximate, and reconnecting can introduce a pause.

### Speaking during reconnection

When the call says **Reconnecting — Still listening**, you can keep speaking. The plugin holds up to 15 seconds of unsent microphone audio in memory. **Sending buffered speech** means it is delivering that audio in order while you can continue talking. Mute, pause or end the call to discard anything still queued. Audio already handed to the socket is never resent.

If the buffer fills, wait for the connection to return and repeat the request. For a protected action, give a fresh approval after recovery or use the on-screen controls. The plugin cannot recover audio that the browser never captured, including when the operating system suspends the microphone.

### Follow a task across chats

- **Transcript** shows what you said, Gemini’s replies and connection updates.
- **Activity** shows tool calls and task updates.
- **Threads** lists running work, recent chats and bot conversations. Select **Progress** to inspect a task or **Target** to direct your next follow-up there.

**Persona** changes how Gemini speaks. **Follow-ups** shows which conversation will receive your next task. A bot name under Follow-ups can appear even when your persona is Hermes.

## Voice settings

New calls default to **Gemini 4 Live**. Choose a **Thinking** level before you start a call. Pick **Fast (default)** for quick conversation and stories. Try **Low**, **Medium** or **High** for questions that take several steps. Your selection survives normal reconnects.

For overlapping voice conversations, select **Gemini Live Duplex 1** under **Model** before starting a call. The next call returns to Gemini 4 Live. Duplex uses Medium when Fast is selected. Choose Low, Medium or High to override it. A Duplex quota error switches the call to Gemini 4 Live with recent transcript context. Check any pending task before asking again.

[Duplex](https://aistudio.google.com/docs/live-api/duplex) is optimized for English. It bills for connected time, including muted silence. End the call when finished. Use Gemini 4 Live for typed turns, timed story prompts and workflows that need spoken task updates.

In Thinking mode the plugin briefly holds short replies to filter out spoken progress updates. You may see **Thinking…** until Gemini finishes. Long answers begin streaming after a short delay, and timed stories stream immediately. The Gemini service can take considerably longer to answer in Thinking mode.

If Gemini reports a tool failure without issuing the call, the plugin can switch to **Fast** for the rest of the call. Watch **Transcript** for the switch and any request to repeat an instruction. A specific English memory lookup such as “Search my memory for my preferred editor” can retry once after a failed reply or ten seconds of progress without a tool call. The retry allows only that read-only lookup. Commands that could change something require a fresh request.

Change these in **Settings → Plugins → Gemini Live Voice**. Each profile has its own preferences under `plugins.entries.gemini-live-voice.settings`.

| Setting | Default | How to use it |
| --- | --- | --- |
| `model` | `gemini-4-live` | Default for each call. The call screen offers Duplex 1 for one call. |
| `voice` | `Laomedeia` | Try different voices during a call. |
| `persona` | `hermes` | Choose Hermes, Concise, Coach or Briefing. Add your own with `custom_personas`. |
| `use_profile_name` | On | Turn off to use **Hermes** as this profile’s spoken name. |
| `turn_detection` | `balanced` | Choose `patient` for longer thinking pauses or `snappy` for quicker replies. |
| `custom_instructions` | Empty | Set a preferred language, teaching style or tone for every call. |

**Try this in Extra instructions** if you like bilingual explanations.

> Speak in natural conversational Hinglish. Keep technical terms in English, explain them in Hindi, and give one practical example before moving on.

## Privacy and permissions

Starting a call streams microphone audio from your client to Google’s Gemini Live API. Your API key stays on the Hermes host. The client receives a single-use session token. Gemini also receives call instructions and tool results, which can include information retrieved from memory, chats or connected services. Google may use free-tier content to improve its products.

| Control | Default | What it allows |
| --- | --- | --- |
| `share_chat_context` | On | Includes the open chat’s title and recent messages when the call starts. |
| `thread_control` | On | Shares thread summaries and task details. Lets you read, steer or stop work by voice. |
| `google_search` | On | Lets Gemini look up current information. |
| `mcp_tools` | On | Exposes the profile’s MCP tool list. Calls go through Hermes with its trust and approval rules. |
| `phone_tools` | On | Allows direct alarm, timer and reminder actions on a paired iPhone with `hermes-mobile-device-access` and the required permissions. |
| `voice_approval` | Off | Lets you answer a single pending approval by saying “approve” or “deny”. |
| `system_checks` | Off | Runs fixed host checks such as uptime, memory and disk usage. |
| `readonly_shell` | Off | Allows limited host commands after command checks and a separate model review. |

> [!TIP]
> To limit automatic chat sharing, turn off **both** `share_chat_context` and `thread_control`. Tool results can still include information you ask Hermes to retrieve.

### Approvals during a call

Hermes decides when delegated work needs permission. Use **Approve** or **Deny** on the call screen. Gemini cannot approve its own requests. The optional AirPods Approvals plugin also supports nodding or shaking your head.

Microphone filtering helps reduce false interruptions, but it **cannot identify who spoke**. Keep voice approval off in shared spaces. If enabled, it requires recent microphone activity, one pending request and a matching whole utterance while Gemini is quiet.

<details>
<summary><strong>How optional host commands work</strong></summary>

The two host checks run outside the usual Hermes approval prompts. Enable only the ones you need.

- `system_checks` uses predefined checks. Spoken text never becomes a command line.
- `readonly_shell` checks programs, arguments and resolved file paths against an allow-list. It blocks shell chaining, redirects, interpreters, elevated commands and sensitive paths. Readable locations are limited to the configured workspace, `/var/log` and selected system files.
- A reviewer model (`readonly_reviewer_model`, default `gemini-3.5-flash-lite`) receives the proposed command and recent call transcript. A failed or unclear review blocks execution.
- Approved commands run with a limited environment, a timeout and capped, redacted output. Available commands and resource limits vary by operating system.

See the [command checks](glive_shell.py) and [complete settings schema](plugin.yaml).

</details>

## Troubleshooting

| If this happens | Try this |
| --- | --- |
| The call won’t start | Run `hermes gemini-live-voice doctor` to check the key, list models and request a test token. |
| A model is unavailable | Run `hermes gemini-live-voice models` to check Gemini 4 Live access. A quota error before the first reply triggers one retry without Search. |
| The dashboard can’t hear you | Check browser and OS microphone permissions. Open the dashboard over HTTPS or localhost. |
| Gemini answers before you finish | Switch turn detection to `patient` and try headphones to reduce speaker feedback. |
| The screen shows **Thinking…** after a short question | Check **Activity** for a running task. For quicker everyday replies, select **Fast** before your next Gemini 4 Live call. |
| The call reconnects | Check **Activity** and **Transcript**. If prompted, repeat your last request. |
| You see two voice entries | Check whether the original `gemini-live` plugin is still enabled in Desktop or the active profile. |

## Development

Edit the shared call engine in [src/engine.js](src/engine.js), the [Desktop interface](src/desktop.js) or the [dashboard interface](src/dashboard.js). The [Python backend](glive_core.py) handles settings, session tokens and tools. Regenerate both bundles after editing the frontend.

```sh
python scripts/build.py
python scripts/build.py --check
node tests/engine.test.mjs
```

<details>
<summary><strong>Run the full test suite or a live test</strong></summary>

In Bash, run `bash scripts/test.sh` for the Python tests, bundle checks and offline engine tests using the Hermes runtime. If the CLI lacks `--print-runtime-command`, set `GLIVE_PYTHON` and `GLIVE_AGENT_ROOT` together. Use `GLIVE_SITE_PACKAGES` and `PYTEST_EXTRA_PATH` for separate dependency directories.

Live tests use real API quota. Use a disposable profile with a key and the Bluebird test data. Replace the example path before running.

```sh
GLIVE_LIVE=1 GLIVE_HOME=/path/to/test-profile node tests/engine.test.mjs
```

On Windows with PowerShell 7 and an installed speech voice, `node tests/duplex_live.mjs` checks the synthetic audio clock and response assertions offline. For a live run, set `GLIVE_HOME` to a disposable test profile and choose one flag. Use `GLIVE_DUPLEX_LIVE=1` for ten minutes of Duplex or `GLIVE_FOUR_LIVE=1` for fifteen minutes of Gemini 4 Live. Both consume API quota.

The test sends synthetic speech, mutes one question and disconnects halfway through. The Gemini 4 test asks a question during the disconnection and compares the captured speech with the outgoing audio in order. It also checks playback, one expected answer per unmuted question, timing gaps and unexpected speech between questions. A model fallback fails the test. Review the transcript for paraphrases or other comments the keyword checks may miss.

The tests use the existing runtime. Starting a second Hermes server or dashboard can disrupt a running service.

</details>

[Codebase guide](docs/CODEBASE_GUIDE.md) · [macOS setup](docs/MAC_SETUP.md) · [Uninstall or switch back](docs/UNINSTALL.md) · [Report an issue](https://github.com/PiyushSinghjnp/Gemini_Live_voice/issues)

## Credits and license

Maintained by [PiyushSinghjnp](https://github.com/PiyushSinghjnp). Derived from [gemini-live](https://github.com/cineglobe/hermes-gemini-live) by cineglobe.

[MIT License](LICENSE) · Original work © 2026 cineglobe · Modifications © 2026 PiyushSinghjnp
