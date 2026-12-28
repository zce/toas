import Gio from 'gi://Gio'
import GLib from 'gi://GLib'

import { process as runCore } from '../core/process.js'
import { providers as registry } from '../core/providers/registry.js'
import {
  primaryReady,
  resolveActiveEndpoints,
  snapshotContext,
  snapshotProcessingConfig,
  snapshotProviderSecrets
} from './config.js'
import { SoupHttpTransport } from './transport.js'

Gio._promisify(Gio.File.prototype, 'query_info_async', 'query_info_finish')
Gio._promisify(Gio.File.prototype, 'load_bytes_async', 'load_bytes_finish')

// Slightly above the recorder's 24 MB PCM cap, so the upload limit only
// rejects recordings the recorder would never produce.
const MAX_AUDIO_BYTES = 25 * 1024 * 1024
const TIMEOUT_MS_BY_ROLE = Object.freeze({ primary: 30000, refine: 15000 })

// Host-side seam to the Core: snapshots the current configuration, loads
// the recording (zero-disk when in-memory bytes are present), and runs one
// processing attempt on a lazily initialized shared Soup session.
export class CoreRunner {
  constructor({ settings, providers = registry }) {
    this._settings = settings
    this._providers = providers
    this._transport = new SoupHttpTransport()
    this._clock = { now: () => GLib.get_monotonic_time() / 1000 }
    this._cachedReady = null
    this._cachedConfig = null
    this._cachedSecrets = null
    this._signalIds = []

    if (typeof this._settings?.connect === 'function') {
      const invalidateConfig = () => {
        this._cachedConfig = null
        this._cachedReady = null
      }
      const invalidateSecrets = () => {
        this._cachedSecrets = null
        this._cachedReady = null
      }
      this._signalIds.push(
        this._settings.connect('changed::processing-config', invalidateConfig),
        this._settings.connect('changed::provider-secrets', invalidateSecrets)
      )
    }
  }

  _getConfig() {
    if (this._signalIds.length > 0) {
      this._cachedConfig ??= snapshotProcessingConfig(this._settings, this._providers)
      return this._cachedConfig
    }
    return snapshotProcessingConfig(this._settings, this._providers)
  }

  _getSecrets() {
    if (this._signalIds.length > 0) {
      this._cachedSecrets ??= snapshotProviderSecrets(this._settings, this._providers)
      return this._cachedSecrets
    }
    return snapshotProviderSecrets(this._settings, this._providers)
  }

  primaryReady() {
    if (this._signalIds.length > 0) {
      if (this._cachedReady === null) {
        this._cachedReady = primaryReady(this._settings, this._providers)
      }
      return this._cachedReady
    }
    return primaryReady(this._settings, this._providers)
  }

  // Opportunistically warms DNS/TCP/TLS connections for the configured
  // endpoints while the user is speaking.
  warmConnection() {
    if (!this._transport || !this._settings || !this._providers) return
    try {
      const config = this._getConfig()
      for (const url of resolveActiveEndpoints(config, this._providers)) {
        this._transport.preconnect(url)
      }
    } catch {
      // Preconnect is best-effort; configuration errors surface on actual run.
    }
  }

  async run(recording, signal, onStage = null) {
    const config = this._getConfig()
    const secrets = this._getSecrets()
    const context = snapshotContext(this._settings)
    const audio = await this._loadAudio(recording, signal)

    return await runCore({
      config,
      audio,
      context,
      secrets,
      runtime: {
        transport: this._transport,
        clock: this._clock,
        timeoutMsByRole: TIMEOUT_MS_BY_ROLE
      },
      signal,
      providers: this._providers,
      onStage
    })
  }

  async _loadAudio(recording, signal) {
    if (signal?.aborted) {
      throw new Error('Processing cancelled')
    }

    // Live recordings keep the finalized WAV in memory to eliminate a
    // redundant disk read immediately after stop(); free the reference right
    // after base64 encoding.
    if (recording.bytes instanceof Uint8Array) {
      const wavBytes = recording.bytes
      recording.bytes = null
      if (wavBytes.byteLength > MAX_AUDIO_BYTES) {
        throw new Error(`Recording exceeds the ${MAX_AUDIO_BYTES / 1024 / 1024} MB upload limit`)
      }
      return {
        kind: 'audio',
        base64: GLib.base64_encode(wavBytes),
        mimeType: recording.mimeType,
        sampleRate: recording.sampleRate,
        durationMs: recording.durationMs
      }
    }

    const cancellable = new Gio.Cancellable()
    const onAbort = () => cancellable.cancel()
    signal?.addEventListener?.('abort', onAbort)

    try {
      const file = Gio.File.new_for_path(recording.path)
      const info = await file.query_info_async(
        Gio.FILE_ATTRIBUTE_STANDARD_SIZE,
        Gio.FileQueryInfoFlags.NONE,
        GLib.PRIORITY_DEFAULT,
        cancellable
      )
      if (info.get_size() > MAX_AUDIO_BYTES) {
        throw new Error(`Recording exceeds the ${MAX_AUDIO_BYTES / 1024 / 1024} MB upload limit`)
      }

      const [contents] = await file.load_bytes_async(cancellable)
      if (signal?.aborted) {
        throw new Error('Processing cancelled')
      }
      return {
        kind: 'audio',
        base64: GLib.base64_encode(contents.get_data()),
        mimeType: recording.mimeType,
        sampleRate: recording.sampleRate,
        durationMs: recording.durationMs
      }
    } finally {
      signal?.removeEventListener?.('abort', onAbort)
    }
  }

  destroy() {
    if (this._settings && this._signalIds.length > 0) {
      for (const id of this._signalIds) this._settings.disconnect(id)
    }
    this._signalIds = []
    this._cachedReady = this._cachedConfig = this._cachedSecrets = null
    this._transport?.destroy()
    this._transport = null
    this._settings = null
    this._providers = null
  }
}
