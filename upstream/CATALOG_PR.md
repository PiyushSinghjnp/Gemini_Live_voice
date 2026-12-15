# Marketplace submission checklist for Gemini Live Voice

Derived from [gemini-live](https://github.com/cineglobe/hermes-gemini-live).
Maintainer [PiyushSinghjnp](https://github.com/PiyushSinghjnp).

1. Review [Hermes admission rule 16](https://github.com/NousResearch/hermes-agent/blob/main/plugin-catalog/README.md).
   Check whether upstream now supports timed narration. Offer the capability upstream
   as a focused pull request first. For a separate capability-based listing, include
   a link showing the author declined it or left it unanswered for 30 days.
2. Publish the reviewed commit to PiyushSinghjnp/Gemini_Live_voice on GitHub.
   Confirm its full SHA is public. Test installation from that exact commit in a clean profile.
3. Render the [entry template](catalog-entry.yaml) with the PowerShell commands below
   from the plugin repository root. Verify the working tree is clean first.
4. Submit only `plugin-catalog/gemini-live-voice.yaml` to NousResearch/hermes-agent.
   Include the upstream pull request, differences, test results, and data disclosures.
   Each new pin needs a separate review.

```powershell
$sha = git rev-parse HEAD
if ($sha -notmatch '^[a-f0-9]{40}$') { throw 'Missing release commit' }
$dir = New-Item -ItemType Directory -Force -Path marketplace-out/plugin-catalog
$entry = Join-Path $dir.FullName 'gemini-live-voice.yaml'
$template = Get-Content upstream/catalog-entry.yaml -Raw -Encoding UTF8
[IO.File]::WriteAllText($entry, $template.Replace('<full 40-character commit sha>', $sha))
hermes plugins validate . --catalog-entry $entry
```

## Draft description for reviewers

Gemini Live Voice adds duration-aware storytelling to Desktop and the web dashboard.
It estimates the narration budget, tracks audio, detects repeated passages and
tries to recover after a disconnect. It separates confirmed requests from possible
microphone noise when deciding whether to retry. Duration and continuity depend
on Gemini. The catalog entry discloses microphone streaming, context sharing,
delegation, paired device actions, and optional host commands.
