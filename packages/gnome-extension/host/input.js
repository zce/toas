import Clutter from 'gi://Clutter'
import GLib from 'gi://GLib'
import Meta from 'gi://Meta'
import Shell from 'gi://Shell'
import * as Main from 'resource:///org/gnome/shell/ui/main.js'

const MODIFIER_MASK = Clutter.ModifierType.CONTROL_MASK | Clutter.ModifierType.SHIFT_MASK | Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.SUPER_MASK

// Fallback poll interval while modifiers are held; stage captured-event detects
// normal modifier releases in < 1 ms so the fallback only guards edge cases.
const FALLBACK_POLL_INTERVAL_MS = 80

// Push-to-talk keybinding. With modifiers held, recording runs until the
// held modifiers are released (event-driven with low-frequency fallback poll);
// without modifiers it degrades to a start/stop toggle.
export class PushToTalkBinding {
  constructor({ settings, canStart, onToggle, onBegin, onEnd }) {
    this._settings = settings
    this._canStart = canStart
    this._onToggle = onToggle
    this._onBegin = onBegin
    this._onEnd = onEnd
    this._pollId = 0
    this._capturedEventId = 0
    this._enabled = false
  }

  enable() {
    if (this._enabled) {
      return
    }

    Main.wm.addKeybinding('push-to-talk', this._settings, Meta.KeyBindingFlags.NONE, Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW, () =>
      this._activate()
    )
    this._enabled = true
  }

  _activate() {
    if (this._pollId || this._capturedEventId) {
      return
    }

    const heldModifiers = global.get_pointer()[2] & MODIFIER_MASK

    // GNOME's keybinding callback only gives us the press. With no modifier
    // there is no cheap/reliable release signal, so degrade to toggle mode.
    if (heldModifiers === 0) {
      if (this._canStart()) {
        this._onToggle?.()
      }
      return
    }

    if (!this._canStart()) {
      return
    }

    this._onBegin?.()

    const releaseIfDone = () => {
      if ((global.get_pointer()[2] & heldModifiers) !== 0) {
        return false
      }
      this._stopReleaseWatch()
      this._onEnd?.()
      return true
    }

    this._capturedEventId = global.stage.connect('captured-event', (_actor, event) => {
      if (event.type() === Clutter.EventType.KEY_RELEASE) {
        releaseIfDone()
      }
      return Clutter.EVENT_PROPAGATE
    })

    this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FALLBACK_POLL_INTERVAL_MS, () => {
      return releaseIfDone() ? GLib.SOURCE_REMOVE : GLib.SOURCE_CONTINUE
    })
  }

  _stopReleaseWatch() {
    if (this._capturedEventId) {
      global.stage.disconnect(this._capturedEventId)
      this._capturedEventId = 0
    }
    if (this._pollId) {
      GLib.source_remove(this._pollId)
      this._pollId = 0
    }
  }

  destroy() {
    this._stopReleaseWatch()

    if (this._enabled) {
      Main.wm.removeKeybinding('push-to-talk')
      this._enabled = false
    }

    this._settings = null
    this._canStart = null
    this._onToggle = null
    this._onBegin = null
    this._onEnd = null
  }
}
