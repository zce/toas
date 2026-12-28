# core

Runtime-agnostic processing core shared by toas hosts.

The core owns the primary audio-to-text step, the optional Refine step,
provider resolution and validation, shared error categories, and Context
handling. It has no GNOME, Gio, Soup, or OpenCode imports.

Hosts provide the runtime seams:

- `transport`: HTTP delivery for provider requests
- `clock`: elapsed-time accounting for traces
- `signal`: cancellation
- persisted config, secrets, audio input, history, and output UI

## Modules

- `process.js` — `process()`, Provider resolution, execution plan, trace helpers
- `providers/` — Provider manifests, protocol mappings, and registry
- `config.js` — shared processing-config defaults, normalization, and Core projection
- `signal.js` — host-neutral cancellation signal
- `wav.js` — pure PCM16 WAV header and silent WAV builders
- `error.js` — stable processing error categories

Host packages consume this source without adding host assumptions to the
core.
