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

export class EarconPlayer {
  constructor(settings) {
    this._settings = settings
    this._player = global.display.get_sound_player()
    this._soundSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.sound' })
    if (!this._player) {
      throw new Error('GNOME Shell sound player is unavailable')
    }

    this._files = new Map()
    this._playing = null

    const directory = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_cache_dir(), 'toas', 'sounds']))
    GLib.mkdir_with_parents(directory.get_path(), 0o700)

    for (const style of CUE_STYLES) {
      for (const kind of ['start', 'end']) {
        const file = directory.get_child(`${kind}-${style}.wav`)
        if (!hasExpectedSize(file, cueByteLength(kind, style))) {
          file.replace_contents(synthesizeCue(kind, style), null, false, Gio.FileCreateFlags.PRIVATE, null)
        }
        this._files.set(`${kind}-${style}`, file)
      }
    }
  }

  play(kind) {
    this.cancel()
    const requested = this._settings.get_string(`sound-${kind}-style`)
    if (requested === 'none' || !this._soundSettings.get_boolean('event-sounds')) {
      return 0
    }

    const fallback = kind === 'start' ? DEFAULT_START_CUE : DEFAULT_END_CUE
    const style = CUE_STYLES.includes(requested) ? requested : fallback
    const file = this._files.get(`${kind}-${style}`)

    try {
      const cancellable = new Gio.Cancellable()
      this._player.play_from_file(file, `Toas recording ${kind}`, cancellable)
      this._playing = cancellable
      return cueDurationMs(kind, style) + CUE_GUARD_MS
    } catch (error) {
      console.warn(`[toas] Could not play ${kind} sound: ${error.message}`)
      return 0
    }
  }

  cancel() {
    this._playing?.cancel()
    this._playing = null
  }

  destroy() {
    this.cancel()
    this._settings = null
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
