# Toas plugin for OpenCode

A standalone user plugin for the OpenCode desktop client (Rune) that records
voice input directly from the composer, then transcribes it with the shared
`packages/core` processing pipeline and optionally refines it. It does not
require the GNOME Shell extension, D-Bus, `gjs`, or the `process` capability.

## Requirements

- OpenCode desktop with plugin contract 1.22 or newer.
- Microphone access, outbound network access, and an OS keychain for API keys
  (the plugin declares the `microphone`, `network`, and `secrets` capabilities).
- A configured primary provider (Qwen, Doubao, or MiMo). Refine supports MiMo
  and OpenAI-compatible text providers.

The plugin is cross-platform through OpenCode's `Audio` API and does not
restrict `os` in `plugin.toml`.

## Install

Link or copy this folder into an OpenCode plugin directory, for example:

```sh
ln -s /path/to/toas/packages/opencode-plugin ~/.config/opencode/plugins/toas
```

Restart OpenCode. On first load, OpenCode asks whether to enable **Toas** and
lists its `microphone`, `network`, and `secrets` capabilities. API keys are
stored in the OS keychain through `Secrets`; they are never written into the
plugin Store.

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

Open **Settings > Toas** to configure:

- Primary provider, model, endpoint, provider-specific fields, and API key.
- Refine on/off, provider, model/parameters, Instructions, failure policy
  (`fallback` keeps the transcript, `abort` fails the voice input).
- Context text shared with providers that support it.
- Audio quality (`minimum` 8 kHz, `low` 12 kHz, `standard` 16 kHz, `high`
  24 kHz, `maximum` 48 kHz) and minimum recording duration (200–2000 ms).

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
  indicator, earcons, History/Private mode/local WAV retention, cross-application
  global shortcuts, and pasting into arbitrary external apps.
- Processing is non-streaming; no partial transcript is shown.
- `init.js` is a generated self-contained CommonJS bundle containing the plugin
  source and `packages/core`. Do not edit it by hand.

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
opencode --plugin-dir packages/opencode-plugin --plugin-index
```