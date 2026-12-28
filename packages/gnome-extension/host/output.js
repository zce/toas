import Clutter from 'gi://Clutter'
import GLib from 'gi://GLib'
import IBus from 'gi://IBus'
import St from 'gi://St'
import * as IBusManager from 'resource:///org/gnome/shell/misc/ibusManager.js'
import * as Main from 'resource:///org/gnome/shell/ui/main.js'

import { deliverText, isTerminalWindow, pasteKeysFor, pressAndReleaseKeys, selectOutputMethod } from './output-policy.js'

export { isTerminalWindow, selectOutputMethod }

// Shell-side text delivery adapter: binds IBus/inputMethod, St.Clipboard,
// focus pinning, and a Clutter virtual keyboard onto output-policy.js.
export class TextPaster {
  constructor(settings) {
    this._settings = settings
    this._clipboard = St.Clipboard.get_default()
    this._keyboard = null
    this._ibusManager = IBusManager.getIBusManager()
    this._ibusFocused = false
    this._cancelled = false
    this._targetWindow = null
    this._delayId = 0
    this._delayResolve = null

    this._ibusManager.connectObject(
      'focus-in', () => { this._ibusFocused = true },
      'focus-out', () => { this._ibusFocused = false },
      this
    )
  }

  getFocusedMonitorIndex() {
    try {
      const index = global.display.focus_window?.get_monitor?.()
      return Number.isInteger(index) && index >= 0 ? index : null
    } catch {
      return null
    }
  }

  captureFocusedWindow() {
    this._targetWindow = global.display.focus_window
    return this._targetWindow
  }

  write(text) {
    this._cancelled = false
    const terminal = isTerminalWindow(this._targetWindow)
    return deliverText({
      text,
      autoPaste: this._settings.get_boolean('auto-paste'),
      restoreClipboard: this._settings.get_boolean('restore-clipboard'),
      directInputAvailable: Boolean(Main.inputMethod?.currentFocus || (this._ibusFocused && this._ibusManager._panelService)),
      terminal,
      targetMatches: () => Boolean(this._targetWindow) && global.display.focus_window === this._targetWindow,
      hasClipboard: () => Boolean(this._clipboard),
      isCancelled: () => this._cancelled,
      commitDirect: value => this._commitDirect(value),
      getClipboardText: () => this._getClipboardText(),
      setClipboardText: value => this._clipboard.set_text(St.ClipboardType.CLIPBOARD, value),
      pasteShortcut: () => this._pasteShortcut(terminal),
      clearTarget: () => { this._targetWindow = null },
      delay: ms => this._delay(ms)
    })
  }

  _commitDirect(text) {
    if (Main.inputMethod?.currentFocus) {
      try {
        Main.inputMethod.commit(text)
        return true
      } catch (error) {
        console.warn(`[toas] Direct input failed, using clipboard fallback: ${error.message}`)
        return false
      }
    }
    if (!this._ibusFocused || !this._ibusManager._panelService) return false
    try {
      this._ibusManager._panelService.commit_text(IBus.Text.new_from_string(text))
      return true
    } catch (error) {
      console.warn(`[toas] IBus direct commit failed, using clipboard fallback: ${error.message}`)
      return false
    }
  }

  cancel() {
    this._cancelled = true
    this._clearDelay()
  }

  _pasteShortcut(terminal) {
    this._keyboard ??= global.stage.context.get_backend().get_default_seat().create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE)
    pressAndReleaseKeys(
      this._keyboard,
      pasteKeysFor(terminal),
      () => GLib.get_monotonic_time(),
      Clutter.KeyState.PRESSED,
      Clutter.KeyState.RELEASED
    )
  }

  _getClipboardText() {
    return new Promise(resolve => {
      this._clipboard.get_text(St.ClipboardType.CLIPBOARD, (_clipboard, text) => resolve(text ?? null))
    })
  }

  _delay(ms) {
    this._clearDelay()
    return new Promise(resolve => {
      this._delayResolve = resolve
      this._delayId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        this._delayId = 0
        this._delayResolve = null
        resolve()
        return GLib.SOURCE_REMOVE
      })
    })
  }

  _clearDelay() {
    if (this._delayId) {
      GLib.source_remove(this._delayId)
      this._delayId = 0
    }
    if (this._delayResolve) {
      const resolve = this._delayResolve
      this._delayResolve = null
      resolve()
    }
  }

  destroy() {
    this._cancelled = true
    this._clearDelay()
    this._ibusManager.disconnectObject(this)
    this._ibusManager = null
    this._keyboard?.run_dispose()
    this._keyboard = null
    this._clipboard = null
    this._targetWindow = null
  }
}
