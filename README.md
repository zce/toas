# toas

Talk Once, Act Smart. Voice input for the desktop, built around one shared
processing core with host-specific packages.

## Packages

- [`packages/core`](packages/core) — runtime-agnostic transcription and
  optional Refine processing, provider contracts, and error semantics.
- [`packages/gnome-extension`](packages/gnome-extension) — GNOME Shell
  extension host for Fedora, GNOME, and Wayland.
- [`packages/opencode-plugin`](packages/opencode-plugin) — standalone OpenCode
  desktop plugin using the shared processing core directly.

## Documentation

- GNOME extension: [`packages/gnome-extension/README.md`](packages/gnome-extension/README.md)
- OpenCode plugin: [`packages/opencode-plugin/README.md`](packages/opencode-plugin/README.md)
- Voice input glossary: [`packages/gnome-extension/CONTEXT.md`](packages/gnome-extension/CONTEXT.md)
- Website and recipes: [`docs/`](docs/)
- License: [MIT](LICENSE)
