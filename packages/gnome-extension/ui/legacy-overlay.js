import Clutter from 'gi://Clutter'
import Pango from 'gi://Pango'
import St from 'gi://St'
import { Spinner } from 'resource:///org/gnome/shell/ui/animation.js'
import * as Main from 'resource:///org/gnome/shell/ui/main.js'

import { AudioLevelMeter } from './level-meter.js'
import { calculateOverlayPosition, selectMonitor } from './placement.js'

const BAR_COUNT = 8
const WAVEFORM_EASE_MS = 120
const OVERLAY_BOTTOM_MARGIN = 112
const OVERLAY_ENTER_MS = 220
const OVERLAY_EXIT_MS = 160

// Standard Shell overlay view: builds St actors, animates show/hide, and
// holds compositor unredirect while visible so the waveform stays smooth.
export class ShellOverlayView {
  constructor() {
    this._levels = Array(BAR_COUNT).fill(0)
    this._levelMeter = new AudioLevelMeter()
    this._barTargets = Array(BAR_COUNT).fill(null)
    this._compositingHeld = false
    this._monitorIndex = null
    this._mode = 'hidden'
    this._private = false

    this._overlay = new St.BoxLayout({
      name: 'toas-legacy-overlay',
      style_class: 'toas-overlay',
      reactive: false,
      visible: false
    })

    this._icon = new St.Icon({
      style_class: 'toas-icon',
      icon_name: 'audio-input-microphone-symbolic',
      y_align: Clutter.ActorAlign.CENTER
    })
    this._bars = new St.BoxLayout({ style_class: 'toas-bars', y_align: Clutter.ActorAlign.CENTER })
    this._barActors = Array.from({ length: BAR_COUNT }, () => {
      const bar = new St.Widget({ style_class: 'toas-bar', y_align: Clutter.ActorAlign.CENTER })
      this._bars.add_child(bar)
      return bar
    })

    this._status = new St.Label({ style_class: 'toas-status', text: '', x_expand: true, y_align: Clutter.ActorAlign.CENTER })
    this._status.get_clutter_text().set_ellipsize(Pango.EllipsizeMode.END)
    this._status.get_clutter_text().set_single_line_mode(true)

    this._spinner = new Spinner(16, { hideOnStop: true })
    this._spinner.add_style_class_name('toas-spinner')

    this._closeButton = new St.Button({
      name: 'toas-close',
      style_class: 'toas-close-button icon-button',
      child: new St.Icon({ icon_name: 'window-close-symbolic', style_class: 'toas-close-icon' }),
      visible: false,
      y_align: Clutter.ActorAlign.CENTER
    })
    this._closeButton.connect('clicked', () => this._onCancelRequested?.())

    this._privateIcon = new St.Icon({
      style_class: 'toas-private-icon',
      icon_name: 'security-medium-symbolic',
      y_align: Clutter.ActorAlign.CENTER
    })

    for (const child of [this._icon, this._bars, this._privateIcon, this._spinner, this._status, this._closeButton]) {
      this._overlay.add_child(child)
    }

    Main.layoutManager.addTopChrome(this._overlay)
    this._overlay.connect('notify::width', () => this._reposition())
    this._overlay.connect('notify::height', () => this._reposition())
    this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => {
      this._monitorIndex = null
      this._reposition()
    })
    this._reposition()
  }

  render(state, message = '') {
    this._status.text = state === 'error' ? truncate(message || 'Voice input failed') : message
  }

  setMode(mode) {
    const recording = mode === 'recording'
    const busy = mode === 'busy'
    const error = mode === 'error'

    if (mode !== this._mode) {
      if (this._mode === 'busy') this._spinner.stop()
      if (busy) this._spinner.play()
      this._mode = mode
    }

    this._icon.visible = recording
    this._bars.visible = recording
    this._status.visible = busy || error
    this._privateIcon.visible = recording && this._private
    this._closeButton.visible = recording || busy
    if (error) this._overlay.add_style_class_name('toas-error')
    else this._overlay.remove_style_class_name('toas-error')
  }

  setOnCancelRequested(handler) {
    this._onCancelRequested = handler
  }

  setMonitor(monitorIndex) {
    this._monitorIndex = Number.isInteger(monitorIndex) && monitorIndex >= 0 ? monitorIndex : null
    this._reposition()
  }

  setPrivate(enabled) {
    this._private = Boolean(enabled)
    if (this._private) this._overlay.add_style_class_name('toas-private')
    else this._overlay.remove_style_class_name('toas-private')
    this._privateIcon.visible = this._mode === 'recording' && this._private
    this._reposition()
  }

  resetLevels() {
    this._levelMeter.reset()
    this._levels.fill(0)
    this._barTargets.fill(null)
    for (const bar of this._barActors) {
      bar.remove_all_transitions()
      bar.height = -1
    }
  }

  show() {
    this._reposition()
    this._overlay.remove_all_transitions()
    this._setCompositingHeld(true)

    if (this._overlay.visible || !St.Settings.get().enable_animations) {
      this._overlay.opacity = 255
      this._overlay.translation_y = 0
      this._overlay.show()
      return
    }

    const [, width] = this._overlay.get_preferred_width(-1)
    const [, height] = this._overlay.get_preferred_height(width)
    this._overlay.opacity = 0
    this._overlay.translation_y = height
    this._overlay.show()
    this._overlay.ease({ opacity: 255, translation_y: 0, duration: OVERLAY_ENTER_MS, mode: Clutter.AnimationMode.EASE_OUT_CUBIC })
  }

  hide() {
    this._overlay.remove_all_transitions()
    if (!this._overlay.visible || !St.Settings.get().enable_animations) {
      this._finishHide()
      return
    }
    this._overlay.ease({
      opacity: 0,
      duration: OVERLAY_EXIT_MS,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      onStopped: () => { if (this._overlay?.opacity === 0) this._finishHide() }
    })
  }

  setLevel(level) {
    const displayLevel = this._levelMeter.push(level)
    if (this._levelMeter.active) {
      this._levels.unshift(displayLevel)
      this._levels.length = BAR_COUNT
    } else {
      this._levels.fill(0)
    }

    const restingHeight = this._barActors[0]?.get_theme_node().get_height() ?? 0
    const maxHeight = this._bars?.get_theme_node().get_height() ?? 0
    if (restingHeight <= 0 || maxHeight < restingHeight) return

    this._barActors.forEach((bar, index) => {
      const height = Math.round(restingHeight + (this._levels[index] ?? 0) * (maxHeight - restingHeight))
      if (this._barTargets[index] === null) this._barTargets[index] = restingHeight
      if (height === this._barTargets[index]) return
      this._barTargets[index] = height
      bar.ease({ height, duration: WAVEFORM_EASE_MS, mode: Clutter.AnimationMode.LINEAR })
    })
  }

  _finishHide() {
    this._overlay.hide()
    this._mode = 'hidden'
    this._spinner.stop()
    this._closeButton.visible = false
    this._setCompositingHeld(false)
  }

  _reposition() {
    const monitor = selectMonitor(Main.layoutManager.monitors, Main.layoutManager.primaryMonitor, this._monitorIndex)
    if (!monitor || !this._overlay) return
    const [, width] = this._overlay.get_preferred_width(-1)
    const [, height] = this._overlay.get_preferred_height(width)
    const { x, y } = calculateOverlayPosition(monitor, width, height, OVERLAY_BOTTOM_MARGIN)
    this._overlay.set_position(x, y)
  }

  _setCompositingHeld(held) {
    if (this._compositingHeld === held) return
    if (held) global.compositor.disable_unredirect()
    else global.compositor.enable_unredirect()
    this._compositingHeld = held
  }

  destroy() {
    this._spinner?.stop()
    this._onCancelRequested = null
    this._overlay?.remove_all_transitions()
    this._setCompositingHeld(false)
    if (this._monitorsChangedId) Main.layoutManager.disconnect(this._monitorsChangedId)
    if (this._overlay) {
      Main.layoutManager.removeChrome(this._overlay)
      this._overlay.destroy()
    }
    this._overlay = this._icon = this._spinner = this._status = this._closeButton = this._privateIcon = null
    this._barActors = []
    this._barTargets = []
  }
}

function truncate(text) {
  const value = (text ?? '').trim()
  return value.length <= 42 ? value : `${value.slice(0, 41)}…`
}
