# Uninstall or switch back

End the call and disable Gemini Live Voice in Desktop. In the intended profile run

```bash
hermes plugins disable gemini-live-voice
hermes plugins remove gemini-live-voice
```

Repeat only for profiles where you installed this fork. Keep shared API keys if other
tools use them. To switch back to an existing original installation, run
`hermes plugins enable gemini-live`, re-enable it in Desktop and restart the app.
