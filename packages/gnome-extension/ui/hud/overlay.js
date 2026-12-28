import Clutter from 'gi://Clutter'
import GLib from 'gi://GLib'
import Pango from 'gi://Pango'
import St from 'gi://St'
import * as Main from 'resource:///org/gnome/shell/ui/main.js'

import {
  DEFAULT_HUD_THEME,
  HUD_EXIT_WIDTH,
  HUD_FPS,
  HUD_HEIGHT,
  HUD_PROCESS_WIDTH,
  HUD_RECORD_WIDTH,
  HUD_TIMING,
  HoverIntent,
  HudRenderer,
  HudSignal,
  getHudTheme,
  processingPatternForState
} from './engine.js'
import { calculateOverlayPosition, selectMonitor } from '../placement.js'

const BOTTOM_MARGIN = 112
const GLOW_OPACITY = 255
const GLOW_ENTER_MS = 300
const GLOW_FADE_MS = 180
const OVERLAY_FADE_MS = 240

export class HudOverlayView {
  constructor(hudTheme = DEFAULT_HUD_THEME) {
    this._signal = new HudSignal()
    this._renderer = new HudRenderer(hudTheme)
    this._hover = 0
    this._pointer = 0.5
    this._press = 0
    this._pressTarget = 0
    this._hoverIntent = new HoverIntent()
    this._timer = 0
    this._cancelRequested = false
    this._exitStarted = 0
    this._exitDuration = HUD_TIMING.completeMs
    this._exitProgress = 0
    this._mode = 'hidden'
    this._monitorIndex = null
    this._compositingHeld = false
    this._hiding = false
    this._privateMode = false
    this._destroyed = false
    this._themeClass = null

    this._glow = new St.Widget({
      style_class: 'toas-hud-glow',
      visible: false,
      reactive: false,
      can_focus: false,
      opacity: 0
    })

    this._canvas = new St.DrawingArea({
      name: 'toas-hud-canvas',
      width: HUD_RECORD_WIDTH,
      height: HUD_HEIGHT,
      y_align: Clutter.ActorAlign.CENTER
    })
    this._canvas.connect('repaint', area => this._repaint(area))

    this._error = new St.Label({ style_class: 'toas-hud-error-label', visible: false, y_align: Clutter.ActorAlign.CENTER })
    this._error.get_clutter_text().set_ellipsize(Pango.EllipsizeMode.END)
    this._error.get_clutter_text().set_single_line_mode(true)

    const content = new St.BoxLayout()
    content.add_child(this._canvas)
    content.add_child(this._error)

    this._overlay = new St.Button({
      name: 'toas-hud-overlay',
      style_class: 'toas-hud-overlay',
      height: HUD_HEIGHT,
      child: content,
      visible: false,
      reactive: true,
      track_hover: true,
      can_focus: true,
      accessible_name: 'Cancel voice input'
    })
    this._syncThemeSurface()

    this._overlay.connect('clicked', () => {
      if (!this._hiding && this._isHudMode()) {
        // A stationary click only arms the cancel glyph; the second click
        // (or a hover followed by one click) cancels the live voice input.
        if (!this._hoverIntent.active) {
          this._hoverIntent.active = true
          this._syncInteraction()
          return
        }
        this._cancelRequested = true
        this._onCancelRequested?.()
      }
    })
    this._overlay.connect('motion-event', (_actor, event) => {
      if (!this._hiding && this._isHudMode()) {
        const [x, y] = event.get_coords()
        const actorX = this._overlay.get_transformed_position()[0]
        this._pointer = Math.max(0, Math.min(1, (x - actorX) / Math.max(1, this._overlay.width)))
        const wasHovering = this._hoverIntent.active
        this._hoverIntent.move(x, y)
        if (this._hoverIntent.active !== wasHovering) this._syncInteraction()
      }
      return Clutter.EVENT_PROPAGATE
    })
    this._overlay.connect('leave-event', () => {
      const wasHovering = this._hoverIntent.active
      this._hoverIntent.reset()
      this._pressTarget = 0
      if (wasHovering) this._syncInteraction()
      return Clutter.EVENT_PROPAGATE
    })
    this._overlay.connect('button-press-event', (_actor, event) => {
      if (!this._hiding && this._isHudMode() && event.get_button() === Clutter.BUTTON_PRIMARY) {
        this._pressTarget = 1
        this._syncInteraction()
      }
      return Clutter.EVENT_PROPAGATE
    })
    this._overlay.connect('button-release-event', () => {
      this._pressTarget = 0
      this._syncInteraction()
      return Clutter.EVENT_PROPAGATE
    })

    Main.layoutManager.addTopChrome(this._glow)
    Main.layoutManager.addTopChrome(this._overlay)
    this._overlay.connect('notify::width', () => this._syncTranslation())
    this._overlay.connect('notify::height', () => this._syncTranslation())
    this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => {
      this._monitorIndex = null
      this._reposition()
    })
    this._reposition()
  }

  _isHudMode() {
    return this._mode === 'recording' || this._mode === 'busy'
  }

  _syncThemeSurface(theme = this._renderer.theme) {
    if (this._themeClass) {
      for (const actor of [this._glow, this._overlay]) {
        if (actor) actor.remove_style_class_name(this._themeClass)
      }
    }
    this._themeClass = `toas-hud-theme-${theme.id}`
    for (const actor of [this._glow, this._overlay]) {
      if (actor) actor.add_style_class_name(this._themeClass)
    }
  }

  _syncPrivateSurface() {
    const active = this._privateMode && this._isHudMode()
    for (const actor of [this._glow, this._overlay]) {
      if (!actor) continue
      if (active) actor.add_style_class_name('toas-hud-private')
      else actor.remove_style_class_name('toas-hud-private')
    }
  }

  setHudTheme(id) {
    if (!this._renderer) return
    const theme = this._renderer.setTheme(id)
    this._syncThemeSurface(getHudTheme(theme.id))
    this._canvas?.queue_repaint()
  }

  setPrivate(enabled) {
    const next = Boolean(enabled)
    if (this._privateMode === next) return
    this._privateMode = next
    this._syncPrivateSurface()
    this._canvas.queue_repaint()
  }

  render(state, message = '') {
    if (state === 'error') {
      this._error.text = String(message || 'Voice input failed').trim()
      return
    }
    this._signal.setProcessingPattern(processingPatternForState(state))
  }

  _syncInteraction() {
    if (St.Settings.get().enable_animations) return
    const targetHover = !this._hiding && this._hoverIntent.active ? 1 : 0
    const targetPress = !this._hiding && this._pressTarget ? 1 : 0
    this._hover = targetHover
    this._press = targetPress
    this._canvas.queue_repaint()
  }

  setMode(mode) {
    const previousMode = this._mode
    this._mode = mode
    const animated = St.Settings.get().enable_animations

    const hudVisible = this._isHudMode()
    this._canvas.visible = hudVisible
    this._error.visible = mode === 'error'
    if (mode === 'error') this._overlay.add_style_class_name('toas-hud-error')
    else this._overlay.remove_style_class_name('toas-hud-error')
    this._overlay.reactive = hudVisible
    this._overlay.can_focus = hudVisible

    this._syncPrivateSurface()
    const sameVisibleMode = hudVisible && mode === previousMode && !this._hiding
    if (hudVisible) {
      if (mode !== previousMode || this._hiding) {
        const targetWidth = mode === 'recording' ? HUD_RECORD_WIDTH : HUD_PROCESS_WIDTH
        this._canvas.remove_all_transitions()
        if (!this._hiding && previousMode === 'recording' && mode === 'busy' && animated) {
          this._canvas.ease({ width: targetWidth, duration: HUD_TIMING.processResizeMs, mode: Clutter.AnimationMode.EASE_IN_OUT_SINE })
        } else {
          this._canvas.width = targetWidth
        }
      }
      this._canvas.queue_repaint()
    } else {
      this._canvas.remove_all_transitions()
      this._fadeGlowOut(GLOW_FADE_MS)
      this._stopAnimation()
    }
    if (!sameVisibleMode) this._reposition()
  }

  setOnCancelRequested(handler) {
    this._onCancelRequested = handler
  }

  setMonitor(index) {
    this._monitorIndex = Number.isInteger(index) && index >= 0 ? index : null
    this._reposition()
  }

  resetLevels() {
    this._signal.reset()
    this._renderer.reset()
    this._cancelRequested = false
    this._hover = 0
    this._pointer = 0.5
    this._press = 0
    this._pressTarget = 0
    this._hoverIntent.reset()
    this._canvas.queue_repaint()
  }

  setLevel(rms) {
    if (this._mode !== 'recording') return
    this._signal.pushRms(rms)
  }

  show() {
    const animated = St.Settings.get().enable_animations
    const hudMode = this._isHudMode()
    if (!this._overlay.visible || this._hiding) {
      const [x, y] = global.get_pointer()
      this._hoverIntent.reset(x, y)
      this._hover = 0
      this._pointer = 0.5
      this._press = 0
      this._pressTarget = 0
    }
    this._hiding = false
    this._exitProgress = 0
    this._cancelRequested = false
    this._overlay.remove_all_transitions()
    this._setCompositingHeld(true)
    this._reposition()

    if (hudMode) {
      const alreadyVisible = this._glow.visible
      this._glow.remove_all_transitions()
      this._glow.show()
      if (animated) {
        if (!alreadyVisible) this._glow.opacity = 0
        this._glow.ease({ opacity: GLOW_OPACITY, duration: GLOW_ENTER_MS, mode: Clutter.AnimationMode.EASE_OUT_CUBIC })
      } else {
        this._glow.opacity = GLOW_OPACITY
      }
    }

    this._overlay.reactive = hudMode
    if (!this._overlay.visible) {
      const finalWidth = this._canvas.width
      if (hudMode && animated) this._canvas.width = HUD_HEIGHT
      this._overlay.show()
      if (animated) {
        if (hudMode) this._canvas.ease({ width: finalWidth, duration: HUD_TIMING.enterMs, mode: Clutter.AnimationMode.EASE_OUT_CUBIC })
        this._overlay.opacity = 0
        this._overlay.ease({ opacity: 255, duration: OVERLAY_FADE_MS, mode: Clutter.AnimationMode.EASE_OUT_CUBIC })
      } else {
        this._overlay.opacity = 255
      }
    } else {
      this._overlay.opacity = 255
    }
    if (hudMode) this._startAnimation()
  }

  hide() {
    if (this._hiding || !this._overlay?.visible) return
    this._hiding = true
    this._overlay.reactive = false
    this._hoverIntent.reset()
    this._pressTarget = 0
    this._overlay.remove_all_transitions()
    this._canvas.remove_all_transitions()

    if (!St.Settings.get().enable_animations) {
      this._finishHide()
      return
    }

    this._exitDuration = this._cancelRequested
      ? HUD_TIMING.cancelMs
      : this._mode === 'busy' ? HUD_TIMING.completeMs : HUD_TIMING.quickExitMs
    this._exitStarted = GLib.get_monotonic_time()
    this._fadeGlowOut(this._exitDuration)

    if (this._canvas.visible) {
      this._canvas.ease({ width: HUD_EXIT_WIDTH, duration: this._exitDuration, mode: Clutter.AnimationMode.EASE_IN_OUT_SINE })
    }
    this._overlay.ease({
      opacity: 0,
      duration: this._exitDuration,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      onStopped: () => { if (this._hiding && !this._destroyed) this._finishHide() }
    })
  }

  _finishHide() {
    this._stopAnimation()
    this._signal.reset()
    this._renderer.reset()
    this._glow.remove_all_transitions()
    this._glow.opacity = 0
    this._glow.hide()
    this._overlay.hide()
    this._mode = 'hidden'
    this._syncPrivateSurface()
    this._hover = 0
    this._pointer = 0.5
    this._press = 0
    this._pressTarget = 0
    this._hoverIntent.reset()
    this._cancelRequested = false
    this._exitProgress = 0
    this._hiding = false
    this._setCompositingHeld(false)
  }

  _fadeGlowOut(duration) {
    if (!this._glow.visible) return
    this._glow.remove_all_transitions()
    if (!St.Settings.get().enable_animations) {
      this._glow.opacity = 0
      this._glow.hide()
      return
    }
    this._glow.ease({
      opacity: 0,
      duration,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      onStopped: () => { if (!this._destroyed && this._glow?.opacity === 0) this._glow.hide() }
    })
  }

  _startAnimation() {
    if (this._timer) return
    let previous = GLib.get_monotonic_time()
    this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, Math.round(1000 / HUD_FPS), () => {
      if (this._destroyed || !this._overlay.visible || !this._isHudMode()) {
        this._timer = 0
        return GLib.SOURCE_REMOVE
      }
      const animated = St.Settings.get().enable_animations
      const now = GLib.get_monotonic_time()
      if (!animated && now - previous < HUD_TIMING.reducedRepaintMs * 1000) return GLib.SOURCE_CONTINUE
      const dt = Math.min(animated ? 0.1 : 0.16, (now - previous) / 1000000)
      previous = now
      this._signal.advance(dt, this._mode, !animated)
      if (this._hiding) {
        this._exitProgress = Math.min(1, (now - this._exitStarted) / (this._exitDuration * 1000))
      }
      const targetHover = !this._hiding && this._hoverIntent.active ? 1 : 0
      const targetPress = !this._hiding && this._pressTarget ? 1 : 0
      if (animated) {
        this._hover += (targetHover - this._hover) * (1 - Math.exp(-dt / 0.105))
        this._press += (targetPress - this._press) * (1 - Math.exp(-dt / 0.07))
      } else {
        this._hover = targetHover
        this._press = targetPress
      }
      this._canvas.queue_repaint()
      return GLib.SOURCE_CONTINUE
    })
  }

  _stopAnimation() {
    if (this._timer) {
      GLib.source_remove(this._timer)
      this._timer = 0
    }
  }

  _repaint(area) {
    if (!this._isHudMode()) return
    const cr = area.get_context()
    try {
      const [w, h] = area.get_surface_size()
      this._renderer.paintSurface(cr, w, h, this._signal, this._hover, this._exitProgress, {
        pointer: this._pointer,
        press: this._press,
        cancel: this._cancelRequested,
        private: this._privateMode
      })
    } finally {
      cr.$dispose()
    }
  }

  _positionGlow(x, y, width, height) {
    this._glow.set_position(Math.round(x + (width - this._glow.width) / 2), Math.round(y + (height - this._glow.height) / 2))
  }

  _reposition() {
    if (!this._overlay) return
    const monitor = selectMonitor(Main.layoutManager.monitors, Main.layoutManager.primaryMonitor, this._monitorIndex)
    if (!monitor) return
    const [, w] = this._overlay.get_preferred_width(-1)
    const [, h] = this._overlay.get_preferred_height(w)
    const { x, y } = calculateOverlayPosition(monitor, w, h, BOTTOM_MARGIN)
    this._overlay.set_position(x, y)
    this._positionGlow(x, y, w, h)
    this._overlay.translation_x = 0
    this._overlay.translation_y = 0
  }

  _syncTranslation() {
    const monitor = selectMonitor(Main.layoutManager.monitors, Main.layoutManager.primaryMonitor, this._monitorIndex)
    if (!monitor || !this._overlay || this._overlay.width <= 0 || this._overlay.height <= 0) return
    const { x, y } = calculateOverlayPosition(monitor, this._overlay.width, this._overlay.height, BOTTOM_MARGIN)
    this._overlay.translation_x = x - this._overlay.x
    this._overlay.translation_y = y - this._overlay.y
    this._positionGlow(x, y, this._overlay.width, this._overlay.height)
  }

  _setCompositingHeld(held) {
    if (this._compositingHeld === held) return
    if (held) global.compositor.disable_unredirect()
    else global.compositor.enable_unredirect()
    this._compositingHeld = held
  }

  destroy() {
    this._destroyed = true
    this._stopAnimation()
    this._renderer?.clear()
    this._canvas?.remove_all_transitions()
    this._glow?.remove_all_transitions()
    this._overlay?.remove_all_transitions()
    this._setCompositingHeld(false)
    if (this._monitorsChangedId) Main.layoutManager.disconnect(this._monitorsChangedId)
    for (const actor of [this._glow, this._overlay]) {
      if (actor) {
        Main.layoutManager.removeChrome(actor)
        actor.destroy()
      }
    }
    this._overlay = this._glow = this._canvas = this._error = this._signal = this._renderer = this._onCancelRequested = this._themeClass = null
    this._hoverIntent?.reset()
    this._hoverIntent = null
  }
}
