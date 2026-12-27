# toas

**Talk Once, Act Smart.**

Push-to-talk voice input for **GNOME Shell** and **OpenCode Desktop**, built
around one shared processing core with host-specific packages.

[Website](https://toas.cc/) · [GNOME extension](packages/gnome-extension/README.md) · [OpenCode plugin](packages/opencode-plugin/README.md) · [Recipes](docs/recipes.md) · [MIT License](LICENSE)

## What is toas?

toas turns one spoken thought into clean text where you are already working.
It keeps the desktop layer small and cloud intelligence pluggable: you choose
the transcription provider, optionally add a Refine pass, and only the
explicitly recorded audio is uploaded.

The same product flow works in two native hosts:

```text
record → transcribe → optional refine → insert
```

| Host | Where it lives | Highlights |
| --- | --- | --- |
| **GNOME extension** | GNOME Shell top bar with a global push-to-talk shortcut | On-screen voice overlay, top-bar indicator, local History, Private mode, focused-app insertion, Connection tests |
| **OpenCode plugin** | OpenCode Desktop composer toolbar and palette commands | Composer microphone slot, caret/selection insertion, OS keychain API keys, Connection tests, standalone with no GNOME or `process` dependency |

Both hosts share the same processing core, provider contracts, Context
semantics, Refine behavior, and error handling.

## Features

- **Speak naturally, insert cleanly.** Record, stop, and get text in the app
  or composer you are already using. If the target window or route changes
  while processing, the result stays on your clipboard.
- **Provider-driven transcription.** Choose Qwen (default recommendation),
  Doubao, or MiMo for audio transcription, with editable model IDs and
  provider-specific fields such as Language and Endpoint.
- **Optional unified Refine.** Clean up, translate, format, or rewrite the
  transcript through any OpenAI-compatible Chat Completions endpoint, with
  user-owned Instructions and `Provider default` / `Off` reasoning.
- **Context that is separate from Instructions.** Context is reference
  material (names, terms, background) sent only to providers whose resolved
  capabilities support it; Instructions control how Refine transforms text.
- **Connection tests.** Verify transcription and Refine configuration with a
  short real request before recording.
- **No local model runtime.** There are no model weights to download and no
  always-on inference service; each host stays focused on capture, settings,
  secrets, and output.

## Privacy and host boundaries

- No background listening, telemetry, or automatic inspection of files,
  clipboard, desktop, or projects. Audio is captured only during an explicit
  recording and uploaded only after you stop.
- Transcript text and audio sent to a provider are governed by that provider's
  privacy policy. Context is sent only to providers that advertise Context
  support.
- Local retention follows the host:
  - **GNOME extension:** keeps local History and optional retained recordings
    under the XDG state directory, bounded by retention settings and **Private
    mode**. API keys live in GNOME settings (with environment-variable
    fallbacks). See [Privacy, Clearly Bounded](packages/gnome-extension/README.md#privacy-clearly-bounded).
  - **OpenCode plugin:** keeps settings in the OpenCode plugin Store and API
    keys in the OS keychain through `Secrets`; it does not keep a local
    history or recording archive. See [Boundaries](packages/opencode-plugin/README.md#boundaries).
- Processing is non-streaming: there is no partial transcript while a request
  is running.

## Packages

| Package | Description |
| --- | --- |
| [`packages/core`](packages/core) | Runtime-agnostic processing core: primary audio-to-text step, optional Refine step, provider registry, validation, Context, and stable error categories. No GNOME, GIO, Soup, or OpenCode imports. |
| [`packages/gnome-extension`](packages/gnome-extension) | GNOME Shell extension host for Fedora, GNOME Shell 49 / 50 / 51, and Wayland with PipeWire. |
| [`packages/opencode-plugin`](packages/opencode-plugin) | Standalone OpenCode desktop plugin host, cross-platform through OpenCode's `Audio`, `Http`, `Secrets`, and `Store` services. |
| [`docs/`](docs) | Official website, recipes, and host installers. |

## Install

### GNOME extension

```bash
curl -fsSL https://toas.cc/gnome-extension/install.sh | bash
```

Requires Fedora, GNOME Shell 49 / 50 / 51, Wayland, PipeWire (`pw-record`),
`curl`, `tar`, `glib-compile-schemas`, and `gnome-extensions`. After
installing, open Preferences to choose a provider and add its API key:

```bash
gnome-extensions prefs toas@zce.me
```

Uninstall with:

```bash
curl -fsSL https://toas.cc/gnome-extension/uninstall.sh | bash
```

See the [GNOME extension README](packages/gnome-extension/README.md) for
private mode, History, shortcuts, output behavior, and provider details.

### OpenCode plugin

```bash
curl -fsSL https://toas.cc/opencode-plugin/install.sh | bash
```

Requires OpenCode Desktop with plugin contract 1.22 or newer. The installer
places the plugin in `~/.config/opencode/plugins/toas` (or
`$OPENCODE_CONFIG_DIR/plugins/toas`) and needs `curl` and `tar`. Restart
OpenCode, enable **Toas**, then open **Settings > Toas** to configure
transcription, Context, Refine, and Recording.

Uninstall with:

```bash
curl -fsSL https://toas.cc/opencode-plugin/uninstall.sh | bash
```

See the [OpenCode plugin README](packages/opencode-plugin/README.md) for
commands, settings, Context extension points, and boundaries.

### Local install from a checkout

```bash
./docs/gnome-extension/install.sh
./docs/opencode-plugin/install.sh
```

Both installers detect a local checkout and install from its `packages/`
sources; downloaded copies fetch the current `main` snapshot.

## How it works

```text
GNOME extension  ─┐
                  ├─→ packages/core ─→ transcription provider
OpenCode plugin ─┘         │
                            └─→ optional OpenAI-compatible Refine
```

`packages/core` owns provider resolution and validation, the one- or two-step
execution plan, Context handling, and processing traces. Each host supplies
the runtime seams: HTTP transport, clock, cancellation signal, persisted
config, secrets, audio input, and output UI.

Transcription providers currently include **Qwen** (recommended default
`qwen-audio-3.1-asr-flash`), **Doubao**, and **MiMo** (audio only). Optional
Refine uses the unified **OpenAI-compatible** provider with a configurable
Base URL, API key, Model, Instructions, and Reasoning setting.

Product vocabulary is defined in
[`packages/gnome-extension/CONTEXT.md`](packages/gnome-extension/CONTEXT.md).
Practical Context and Refine starting points live in
[`docs/recipes.md`](docs/recipes.md), and the website source is in
[`docs/index.html`](docs/index.html).

## Development

```bash
# GNOME extension checks (GJS, GTK/Adwaita, Soup, schema, headless tests)
cd packages/gnome-extension
./test/release-check.sh

# OpenCode plugin bundle and tests (Bun)
cd packages/opencode-plugin
bun run build
bun test
node --check init.js
```

CI runs both suites, checks shell syntax for the installers, and verifies that
the committed `packages/opencode-plugin/init.js` bundle matches a fresh build.

## License

Released under the [MIT License](LICENSE).
