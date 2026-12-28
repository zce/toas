# Toas plugin for OpenCode

A standalone user plugin for the OpenCode desktop client (Rune) that records
voice input directly from the composer, then transcribes it with the shared
`packages/core` processing pipeline and optionally refines it. It does not
require the GNOME Shell extension, D-Bus, `gjs`, or the `process` capability.

## Requirements

- OpenCode desktop with plugin contract 1.22 or newer.
- Microphone access, outbound network access, and an OS keychain for API keys
  (the plugin declares the `microphone`, `network`, and `secrets` capabilities).
- A configured transcription provider (any registered audio provider, currently
  Qwen, Doubao, or MiMo). Refine uses the unified OpenAI-compatible text
  provider.

The plugin is cross-platform through OpenCode's `Audio` API and does not
restrict `os` in `plugin.toml`.

## Install

### One-line install

The online installer downloads the current `main` snapshot from GitHub and
installs the plugin into `~/.config/opencode/plugins/toas` (or
`$OPENCODE_CONFIG_DIR/plugins/toas`):

```sh
curl -fsSL https://toas.cc/opencode-plugin/install.sh | bash
```

The online installer needs `curl` and `tar`.

### Local install

From the repository root:

```sh
./docs/opencode-plugin/install.sh
```

For development, you can instead link or copy this folder directly:

```sh
ln -s /path/to/toas/packages/opencode-plugin ~/.config/opencode/plugins/toas
```

Restart OpenCode. On first load, OpenCode asks whether to enable **Toas** and
lists its `microphone`, `network`, and `secrets` capabilities. API keys are
stored in the OS keychain through `Secrets`; they are never written into the
plugin Store.

Uninstall with:

```sh
curl -fsSL https://toas.cc/opencode-plugin/uninstall.sh | bash
```

Plugin settings stored in OpenCode and API keys stored in the OS keychain are
left untouched; clear them separately if desired.

## Use

- A microphone button appears in the composer toolbar. Click it to start
  recording; click the red stop button to finish. The button changes
  immediately to a stop icon, then to a spinner labelled "Toas is transcribing…"
  or "Toas is refining…".
- The result is inserted at the composer caret or replaces the active selection,
  with surrounding spaces added when needed. If the active route changed or the
  composer is no longer active, the result is copied to the clipboard instead.
- Recordings shorter than the configured minimum duration (600 ms by default)
  are ignored with a "No speech detected" message.
- Palette commands **Toas: Toggle dictation** and **Toas: Cancel dictation** are
  available; no default keybind is assigned, so users can bind them in
  Settings > Shortcuts.
- Failures use stable Core error categories and localized copy. Cancel and
  disposal release the capture handle and abort in-flight processing.

## Settings

Open **Settings > Toas**. Sections follow the processing flow:

- **Transcription**: Provider, API key, Model, and any manifest-provided
  Language or Endpoint fields. **Test connection** sends a short silent WAV
  through the real configured processor and reports success or a localized
  failure.
- **Context**: shared reference text for providers whose resolved capabilities
  support Context. The status line explains whether Transcription and/or Refine
  will use it.
- **Refine**: optional OpenAI-compatible pass after transcription. Configure
  **Enable Refine**, Base URL, API key, Model, Instructions, Reasoning
  (`Provider default` or `Off`, which sends `reasoning_effort: "none"`),
  and **If refine fails** (`Use transcription` or `Fail voice input`), plus a
  Connection test.
- **Recording**: Audio quality (`minimum` 8 kHz, `low` 12 kHz, `standard`
  16 kHz, `high` 24 kHz, `maximum` 48 kHz) and Minimum duration (200–2000 ms).

Environment-variable API key fallbacks are not available because the plugin
has no process access; enter keys in Settings so they live in the OS keychain.

## Context extension point

`src/context.js` exposes `resolveContext()` and a reserved
`resolveSessionContext()` seam. v1 combines the user's saved Context text with
whatever `resolveSessionContext()` returns (currently `null`). A future version
can derive keywords or terminology from the current OpenCode session
(`Sessions.Routed()`, `Timeline.Turns()`) and have them merged into Core's
`context.text` without changing the controller or Core contract. No extra LLM
call is made for session context.

## Boundaries

- The mic lives in the composer toolbar (`composer.toolbar`), not outside the
  composer.
- GNOME-host features are intentionally not included: overlay/HUD, top-bar
  indicator, earcons, History/Private mode/local WAV retention,
  cross-application global shortcuts, and pasting into arbitrary external apps.
- Settings live in OpenCode's Store with API keys in the OS keychain; there are
  no GNOME settings, environment-variable fallbacks, or local WAV retention.
- Processing is non-streaming; no partial transcript is shown.
- `init.js` is a generated, minified, self-contained CommonJS bundle containing
  the plugin source and `packages/core`. Do not edit it by hand.

## Development

Build the bundle from `src/` and the shared `packages/core` sources:

```sh
bun run build
```

Run the headless test suite (mocked services, no microphone or network calls):

```sh
bun test
```

Check plugin loading without touching the installed plugin:

```sh
opencode-desktop --plugin-dir packages/opencode-plugin --plugin-index
```
