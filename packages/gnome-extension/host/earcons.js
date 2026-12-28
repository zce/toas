import Gio from 'gi://Gio'
import GLib from 'gi://GLib'

import {
  CUE_STYLES,
  DEFAULT_START_CUE,
  DEFAULT_END_CUE,
  cueByteLength,
  cueDurationMs,
  synthesizeCue
} from './earcon-synthesis.js'

const CUE_GUARD_MS = 100

// Synthesizes and caches only the requested earcon WAV files on demand (plus
// an optional low-priority idle warm-up for the currently selected styles), so
// extension enable()/unlock performs zero synchronous disk I/O or DSP work.
export class EarconPlayer {
  constructor(settings) {
    this._settings = settings
    this._player = global.display.get_sound_player()
    this._soundSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.sound' })
    if (!this._player) {
      throw new Error('GNOME Shell sound player is unavailable')
    }

    this._directoryPath = GLib.build_filenamev([GLib.get_user_cache_dir(), 'toas', 'sounds'])
    this._directory = null
    this._dirCreated = false
    this._files = new Map()
    this._playing = null
    this._warmIdleId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
      this._warmIdleId = 0
      this._warmActiveCues()
      return GLib.SOURCE_REMOVE
    })
  }

  play(kind) {
    this.cancel()
    const style = this._resolveStyle(kind)
    if (!style || !this._soundSettings.get_boolean('event-sounds')) {
      return 0
    }

    try {
      const file = this._ensureCueFile(kind, style)
      const cancellable = new Gio.Cancellable()
      this._player.play_from_file(file, `Toas recording ${kind}`, cancellable)
      this._playing = cancellable
      return cueDurationMs(kind, style) + CUE_GUARD_MS
    } catch (error) {
      console.warn(`[toas] Could not play ${kind} sound: ${error.message}`)
      return 0
    }
  }

  _resolveStyle(kind) {
    const requested = this._settings?.get_string?.(`sound-${kind}-style`)
    if (requested === 'none') return null
    const fallback = kind === 'start' ? DEFAULT_START_CUE : DEFAULT_END_CUE
    return CUE_STYLES.includes(requested) ? requested : fallback
  }

  _ensureCueFile(kind, style) {
    const key = `${kind}-${style}`
    let file = this._files.get(key)
    if (file) return file

    if (!this._dirCreated) {
      GLib.mkdir_with_parents(this._directoryPath, 0o700)
      this._directory = Gio.File.new_for_path(this._directoryPath)
      this._dirCreated = true
    }

    file = this._directory.get_child(`${key}.wav`)
    if (!hasExpectedSize(file, cueByteLength(kind, style))) {
      file.replace_contents(synthesizeCue(kind, style), null, false, Gio.FileCreateFlags.PRIVATE, null)
    }
    this._files.set(key, file)
    return file
  }

  _warmActiveCues() {
    if (!this._settings || !this._soundSettings?.get_boolean?.('event-sounds')) return
    for (const kind of ['start', 'end']) {
      const style = this._resolveStyle(kind)
      if (!style) continue
      try {
        this._ensureCueFile(kind, style)
      } catch (error) {
        console.warn(`[toas] Could not prepare ${kind} sound cache: ${error.message}`)
      }
    }
  }

  cancel() {
    this._playing?.cancel()
    this._playing = null
  }

  destroy() {
    if (this._warmIdleId) {
      GLib.source_remove(this._warmIdleId)
      this._warmIdleId = 0
    }
    this.cancel()
    this._settings = null
    this._soundSettings = null
    this._directory = null
    this._files.clear()
  }
}

function hasExpectedSize(file, expectedBytes) {
  try {
    return file.query_info(Gio.FILE_ATTRIBUTE_STANDARD_SIZE, Gio.FileQueryInfoFlags.NONE, null).get_size() === expectedBytes
  } catch {
    return false
  }
}
